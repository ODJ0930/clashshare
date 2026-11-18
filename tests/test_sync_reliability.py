"""3x-ui 同步可靠性、流量账本、删除/接管流程的回归测试。"""
import json
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

import yaml

import app as app_module
from app import (
    XuiApiError, _normalize_xui_client, _normalize_xui_inbound, _refresh_managed_clients, db,
)
from models import User, UserXuiClient, XuiConfig
from test_support import isolated_app, login

UUID = '00000000-0000-4000-8000-000000000001'


def raw_inbound(inbound_id=101, email='xw-u1-in101', **overrides):
    inbound = {
        'id': inbound_id, 'remark': f'node-{inbound_id}', 'protocol': 'vless', 'port': 24000 + inbound_id,
        'enable': True, 'total': 0, 'up': 0, 'down': 0, 'expiryTime': 0, 'reset': 0,
        'settings': {'clients': [{'email': email, 'id': UUID}], 'decryption': 'none'},
        'streamSettings': {'network': 'tcp', 'security': 'none'},
        'sniffing': {'enabled': True},
    }
    inbound.update(overrides)
    return inbound


class XuiTestBase(unittest.TestCase):
    def setUp(self):
        self.app = isolated_app()
        app_module._subscription_cache.clear()
        with self.app.app_context():
            db.create_all()
            backend = XuiConfig(name='b1', base_url='https://panel.example.test', public_host='node.example.test',
                                auth_mode='token', api_token='token')
            user = User(username='xw', subscription_token='user-token', enabled=True)
            db.session.add_all([backend, user])
            db.session.commit()
            self.backend_id, self.user_id = backend.id, user.id
        self.remote = {}  # email -> remote client dict

    def tearDown(self):
        with self.app.app_context():
            db.session.remove()
            db.drop_all()

    def add_mapping(self, email='xw-u1-in101', inbound_id=101, user_id=None, backend_id=None, **fields):
        values = dict(
            user_id=user_id or self.user_id, backend_id=backend_id or self.backend_id, inbound_id=inbound_id,
            inbound_name=f'node-{inbound_id}', inbound_protocol='vless', client_email=email,
            display_name=f'node-{inbound_id}', enabled=True,
            raw_inbound=json.dumps(raw_inbound(inbound_id, email)),
            raw_client=json.dumps({'email': email, 'id': UUID}),
            last_sync_at=datetime.utcnow() - timedelta(days=1),
        )
        values.update(fields)
        with self.app.app_context():
            mapping = UserXuiClient(**values)
            db.session.add(mapping)
            db.session.commit()
            return mapping.id

    def set_remote(self, email, inbound_id=101, enable=True, up=0, down=0, sub_id='', **extra):
        self.remote[email] = dict({'email': email, 'id': UUID, 'enable': enable, 'inboundIds': [inbound_id],
                                   'subId': sub_id, 'traffic': {'up': up, 'down': down}}, **extra)

    def fake_state(self, backend_id):
        inbounds = {101: _normalize_xui_inbound(raw_inbound(101)), 102: _normalize_xui_inbound(raw_inbound(102))}
        clients = {email: _normalize_xui_client(dict(client)) for email, client in self.remote.items()}
        return inbounds, clients

    def refresh(self, xui_request=None):
        calls = []

        def default_request(method, path, json_body=None, config_id=None, **_kwargs):
            calls.append((method, path, json_body))
            return {'success': True}

        with self.app.app_context(), \
                patch('app._xui_fetch_client_state', side_effect=self.fake_state), \
                patch('app._xui_request', side_effect=xui_request or default_request):
            summary = _refresh_managed_clients()
        return summary, calls

    def mapping(self, mapping_id):
        with self.app.app_context():
            mapping = db.session.get(UserXuiClient, mapping_id)
            db.session.expunge(mapping)
            return mapping

    def user(self):
        with self.app.app_context():
            user = db.session.get(User, self.user_id)
            db.session.expunge(user)
            return user


class SyncFreshnessTest(XuiTestBase):
    def test_stale_snapshot_still_served_when_backend_unreachable(self):
        mapping_id = self.add_mapping()
        old_sync = self.mapping(mapping_id).last_sync_at

        with self.app.app_context(), \
                patch('app._xui_fetch_client_state', side_effect=XuiApiError('无法连接 3x-ui', 502)), \
                patch('app._xui_request', side_effect=AssertionError('no remote writes')):
            summary = _refresh_managed_clients()

        mapping = self.mapping(mapping_id)
        self.assertTrue(mapping.enabled)
        self.assertIn('同步失败', mapping.last_error)
        self.assertEqual(mapping.last_sync_at, old_sync)
        self.assertIn(self.backend_id, summary['backend_errors'])

        with self.app.test_client() as client:
            response = client.get('/sub/user/user-token')
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        names = [proxy['name'] for proxy in yaml.safe_load(response.data)['proxies']]
        self.assertEqual(names, ['node-101'])

    def test_missing_remote_client_is_definite_evidence(self):
        mapping_id = self.add_mapping()
        self.refresh()  # remote has no clients at all
        mapping = self.mapping(mapping_id)
        self.assertFalse(mapping.enabled)
        with self.app.test_client() as client:
            self.assertEqual(client.get('/sub/user/user-token').status_code, 404)

    def test_one_failing_backend_or_user_does_not_abort_the_round(self):
        with self.app.app_context():
            backend2 = XuiConfig(name='b2', base_url='https://p2.example.test', auth_mode='token', api_token='t')
            boom = User(username='boom', subscription_token='boom-token')
            other = User(username='other', subscription_token='other-token')
            db.session.add_all([backend2, boom, other])
            db.session.commit()
            backend2_id, boom_id, other_id = backend2.id, boom.id, other.id
        failing = self.add_mapping()  # backend 1 -> unreachable
        boom_mapping = self.add_mapping('boom-u2-in101', user_id=boom_id, backend_id=backend2_id)
        ok_mapping = self.add_mapping('other-u3-in101', user_id=other_id, backend_id=backend2_id)
        self.set_remote('boom-u2-in101', up=1)
        self.set_remote('other-u3-in101', up=7, down=3)

        def state(backend_id):
            if backend_id == self.backend_id:
                raise XuiApiError('down', 502)
            return self.fake_state(backend_id)

        original_plan = app_module._plan_managed_client_actions

        def plan(user, *args):
            if user.username == 'boom':
                raise RuntimeError('unexpected bug')
            return original_plan(user, *args)

        with self.app.app_context(), patch('app._xui_fetch_client_state', side_effect=state), \
                patch('app._plan_managed_client_actions', side_effect=plan), \
                patch('app._xui_request', return_value={'success': True}):
            summary = _refresh_managed_clients()

        self.assertEqual(summary['errors'], 1)
        self.assertIn('同步失败', self.mapping(failing).last_error)
        self.assertEqual(self.mapping(boom_mapping).traffic_used, 0)  # rolled back
        self.assertEqual(self.mapping(ok_mapping).traffic_used, 10)


class DesiredStateTest(XuiTestBase):
    def test_manual_panel_disable_is_not_silently_reenabled(self):
        mapping_id = self.add_mapping(desired_enabled=None)
        self.set_remote('xw-u1-in101', enable=False)
        _summary, calls = self.refresh()
        self.assertEqual([c for c in calls if 'bulk' in c[1]], [])
        mapping = self.mapping(mapping_id)
        self.assertFalse(mapping.enabled)
        self.assertIn('手动禁用', mapping.last_error)

        # 旧版本遗留的 desired_enabled=True 且已与远端一致 -> 被清空，之后同样不会重新启用
        self.set_remote('xw-u1-in101', enable=True)
        self.refresh()
        self.set_remote('xw-u1-in101', enable=False)
        _summary, calls = self.refresh()
        self.assertEqual([c for c in calls if 'bulk' in c[1]], [])

    def test_quota_block_and_restore(self):
        with self.app.app_context():
            user = db.session.get(User, self.user_id)
            user.traffic_limit, user.traffic_used = 100, 200
            db.session.commit()
        mapping_id = self.add_mapping()
        self.set_remote('xw-u1-in101', enable=True)
        _summary, calls = self.refresh()
        self.assertEqual([c[1] for c in calls], ['/panel/api/clients/bulkDisable'])
        mapping = self.mapping(mapping_id)
        self.assertFalse(mapping.enabled)
        self.assertTrue(mapping.desired_enabled)

        with self.app.app_context():
            db.session.get(User, self.user_id).traffic_limit = 0
            db.session.commit()
        self.set_remote('xw-u1-in101', enable=False)
        _summary, calls = self.refresh()
        self.assertEqual([c[1] for c in calls], ['/panel/api/clients/bulkEnable'])
        mapping = self.mapping(mapping_id)
        self.assertTrue(mapping.enabled)
        self.assertIsNone(mapping.desired_enabled)


class SubIdRotationTest(XuiTestBase):
    def test_predictable_sub_id_is_rotated_once(self):
        mapping_id = self.add_mapping(sub_id='xw-u1-in101-sub')
        self.set_remote('xw-u1-in101', sub_id='xw-u1-in101-sub')
        updates = []

        def request(method, path, json_body=None, config_id=None, **_kwargs):
            if path == '/panel/api/clients/get/xw-u1-in101':
                return {'success': True, 'obj': {'client': dict(self.remote['xw-u1-in101'])}}
            if path == '/panel/api/clients/update/xw-u1-in101':
                updates.append(json_body)
                self.remote['xw-u1-in101']['subId'] = json_body['subId']
                return {'success': True}
            raise AssertionError(path)

        self.refresh(request)
        self.assertEqual(len(updates), 1)
        new_sub_id = updates[0]['subId']
        self.assertNotEqual(new_sub_id, 'xw-u1-in101-sub')
        self.assertGreaterEqual(len(new_sub_id), 16)
        self.assertEqual(updates[0]['id'], UUID)  # 凭据不变
        self.assertEqual(self.mapping(mapping_id).sub_id, new_sub_id)

        self.refresh(request)
        self.assertEqual(len(updates), 1)


class TrafficLedgerTest(XuiTestBase):
    def test_manual_reset_is_respected_and_remote_reset_counts(self):
        mapping_id = self.add_mapping()
        self.set_remote('xw-u1-in101', up=100, down=50)
        self.refresh()
        self.assertEqual(self.user().traffic_used, 150)
        self.refresh()
        self.assertEqual(self.user().traffic_used, 150)  # 无新增流量不重复累加

        with self.app.test_client() as client:
            login(client)
            response = client.put(f'/api/users/{self.user_id}', json={'traffic_used_gb': 0})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.user().traffic_used, 0)

        self.set_remote('xw-u1-in101', up=110, down=60)
        self.refresh()
        self.assertEqual(self.user().traffic_used, 20)

        self.set_remote('xw-u1-in101', up=5, down=5)  # 面板重置了客户端流量
        self.refresh()
        self.assertEqual(self.user().traffic_used, 30)
        self.assertEqual(self.mapping(mapping_id).traffic_used, 10)

    def test_deleting_binding_keeps_user_usage(self):
        mapping_id = self.add_mapping()
        self.set_remote('xw-u1-in101', up=100, down=50)
        self.refresh()
        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_request', return_value={'success': True}):
                response = client.delete(f'/api/users/{self.user_id}/xui-clients/{mapping_id}')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.user().traffic_used, 150)


class DeleteFlowTest(XuiTestBase):
    def delete(self, path, request):
        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_request', side_effect=request):
                return client.delete(path)

    def test_delete_binding_succeeds_when_remote_client_already_gone(self):
        mapping_id = self.add_mapping()

        def request(method, path, **_kwargs):
            if path.startswith('/panel/api/clients/del/'):
                raise XuiApiError('client not found', 400)  # 3x-ui: HTTP 200 + success:false
            if path == '/panel/api/clients/list':
                return {'success': True, 'obj': [{'email': 'someone-else'}]}
            raise AssertionError(path)

        response = self.delete(f'/api/users/{self.user_id}/xui-clients/{mapping_id}', request)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        with self.app.app_context():
            self.assertIsNone(db.session.get(UserXuiClient, mapping_id))

    def test_delete_binding_force_removes_local_when_remote_fails(self):
        mapping_id = self.add_mapping()

        def request(*_args, **_kwargs):
            raise XuiApiError('panel down', 502)

        response = self.delete(f'/api/users/{self.user_id}/xui-clients/{mapping_id}', request)
        self.assertEqual(response.status_code, 502)
        response = self.delete(f'/api/users/{self.user_id}/xui-clients/{mapping_id}?force=1', request)
        self.assertEqual(response.status_code, 200)
        self.assertIn('warning', response.get_json())
        with self.app.app_context():
            self.assertIsNone(db.session.get(UserXuiClient, mapping_id))

    def test_delete_user_reports_partial_failures_and_supports_force(self):
        ok_id = self.add_mapping('xw-u1-in101')
        bad_id = self.add_mapping('xw-u1-in102', inbound_id=102)

        def request(method, path, **_kwargs):
            if path == '/panel/api/clients/del/xw-u1-in101':
                return {'success': True}
            if path == '/panel/api/clients/del/xw-u1-in102':
                raise XuiApiError('locked', 400)
            if path == '/panel/api/clients/list':
                return {'success': True, 'obj': [{'email': 'xw-u1-in102'}]}
            raise AssertionError(path)

        response = self.delete(f'/api/users/{self.user_id}', request)
        self.assertEqual(response.status_code, 400)
        body = response.get_json()
        self.assertFalse(body['success'])
        self.assertEqual({item['client_email']: item['deleted'] for item in body['results']},
                         {'xw-u1-in101': True, 'xw-u1-in102': False})
        with self.app.app_context():
            self.assertIsNotNone(db.session.get(User, self.user_id))
            self.assertIsNone(db.session.get(UserXuiClient, ok_id))
            self.assertIsNotNone(db.session.get(UserXuiClient, bad_id))

        response = self.delete(f'/api/users/{self.user_id}?force=1', request)
        self.assertEqual(response.status_code, 200)
        self.assertIn('warning', response.get_json())
        with self.app.app_context():
            self.assertIsNone(db.session.get(User, self.user_id))

    def test_inbound_delete_requires_backend_id(self):
        response = self.delete('/api/xui/inbounds/101', lambda *a, **k: (_ for _ in ()).throw(AssertionError()))
        self.assertEqual(response.status_code, 400)


class BindFlowTest(XuiTestBase):
    def test_orphan_remote_client_is_adopted_instead_of_erroring(self):
        email = f'xw-u{self.user_id}-in101'
        self.set_remote(email, up=40, down=2, sub_id='randomsubid')
        calls = []

        def request(method, path, json_body=None, config_id=None, **_kwargs):
            calls.append(path)
            if path == '/panel/api/clients/add':
                raise AssertionError('orphan must be adopted, not re-created')
            raise AssertionError(path)

        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_fetch_client_state', side_effect=self.fake_state), \
                    patch('app._xui_request', side_effect=request):
                response = client.post(f'/api/users/{self.user_id}/xui-clients',
                                       json={'backend_id': self.backend_id, 'inbound_ids': [101]})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        with self.app.app_context():
            mapping = UserXuiClient.query.one()
            self.assertEqual(mapping.client_email, email)
            self.assertEqual(mapping.sub_id, 'randomsubid')
            self.assertEqual(mapping.last_seen_up, 40)
        self.assertEqual(self.user().traffic_used, 0)  # 接管前的流量不重复计入

    def test_new_clients_get_random_sub_id_and_unique_display_names(self):
        created = []

        def request(method, path, json_body=None, config_id=None, **_kwargs):
            if path == '/panel/api/clients/add':
                created.append(json_body['client'])
                self.set_remote(json_body['client']['email'], inbound_id=json_body['inboundIds'][0],
                                sub_id=json_body['client']['subId'])
                return {'success': True}
            raise AssertionError(path)

        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_fetch_client_state', side_effect=self.fake_state), \
                    patch('app._xui_request', side_effect=request):
                response = client.post(f'/api/users/{self.user_id}/xui-clients', json={
                    'backend_id': self.backend_id, 'inbound_ids': [101, 102], 'display_name': 'same'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(len(created), 2)
        for client_payload in created:
            self.assertFalse(client_payload['subId'].endswith('-sub'))
            self.assertGreaterEqual(len(client_payload['subId']), 16)
        with self.app.app_context():
            names = sorted(m.display_name for m in UserXuiClient.query.all())
        self.assertEqual(names, ['same', 'same (2)'])

    def test_display_name_must_be_unique_per_user_on_edit(self):
        self.add_mapping('xw-u1-in101', display_name='alpha')
        second = self.add_mapping('xw-u1-in102', inbound_id=102, display_name='beta')
        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_request', side_effect=AssertionError('no remote call')):
                response = client.put(f'/api/users/{self.user_id}/xui-clients/{second}',
                                      json={'display_name': 'alpha'})
        self.assertEqual(response.status_code, 400)


class GenericClientRouteTest(XuiTestBase):
    def test_generic_delete_and_update_keep_mapping_consistent(self):
        mapping_id = self.add_mapping()
        remote_client = {'email': 'xw-u1-in101', 'id': UUID, 'enable': True, 'subId': 'abc'}

        def request(method, path, json_body=None, config_id=None, **_kwargs):
            if path == '/panel/api/clients/get/xw-u1-in101':
                return {'success': True, 'obj': {'client': dict(remote_client), 'inboundIds': [101]}}
            if path == '/panel/api/clients/update/xw-u1-in101':
                remote_client.update(json_body)
                return {'success': True}
            if path == '/panel/api/clients/del/xw-u1-in101':
                return {'success': True}
            raise AssertionError(path)

        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_request', side_effect=request):
                response = client.put(f'/api/xui/clients/xw-u1-in101?backend_id={self.backend_id}',
                                      json={'enable': 'false', 'comment': 'paused'})
                self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
                self.assertFalse(self.mapping(mapping_id).enabled)
                self.assertEqual(self.mapping(mapping_id).comment, 'paused')

                response = client.put(f'/api/xui/clients/xw-u1-in101?backend_id={self.backend_id}',
                                      json={'email': 'renamed'})
                self.assertEqual(response.status_code, 400)

                response = client.delete(f'/api/xui/clients/xw-u1-in101?backend_id={self.backend_id}')
                self.assertEqual(response.status_code, 200)
        with self.app.app_context():
            self.assertIsNone(db.session.get(UserXuiClient, mapping_id))


if __name__ == '__main__':
    unittest.main()
