"""节点导入/链式引用/SSRF/订阅输出与通用 API 输入校验的回归测试。"""
import base64
import json
import socket
import unittest
from unittest.mock import patch

import yaml

import app as app_module
from app import ApiError, db
from models import Node, Subscription, User, UserXuiClient, XuiConfig
from test_support import isolated_app, login


def ss_config(name, **extra):
    config = {'name': name, 'type': 'ss', 'server': 'example.test', 'port': 443,
              'cipher': 'aes-128-gcm', 'password': 'pw'}
    config.update(extra)
    return config


class AppTestBase(unittest.TestCase):
    def setUp(self):
        self.app = isolated_app()
        app_module._subscription_cache.clear()
        with self.app.app_context():
            db.create_all()

    def tearDown(self):
        app_module._subscription_cache.clear()
        with self.app.app_context():
            db.session.remove()
            db.drop_all()

    def add_node(self, config, order=0):
        with self.app.app_context():
            node = Node(name=config['name'], original_name=config['name'], protocol=config['type'], order=order)
            node.set_config(config)
            db.session.add(node)
            db.session.commit()
            return node.id


class ImportSanitizationTest(AppTestBase):
    def test_imported_nodes_cannot_reference_nodes_outside_the_batch(self):
        secret_id = self.add_node(ss_config('Secret'), order=1)
        self.add_node(ss_config('A'), order=2)  # 旧的同名节点，不应被新导入的链式节点绑定
        content = yaml.safe_dump({'proxies': [
            ss_config('A', **{'dialer-proxy': 'Secret', '__chain_links': {'dialer': [secret_id]}, '__hidden': True}),
            {'name': 'R', 'type': 'relay', 'proxies': ['Secret', 'A']},
            ss_config('C', **{'dialer-proxy': 'A'}),
        ]}, allow_unicode=True)

        with self.app.test_client() as client:
            login(client)
            with patch('app._fetch_subscription_content', return_value=content):
                response = client.post('/api/nodes/batch-import', json={'url': 'https://sub.example.test/x'})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        self.assertEqual(response.get_json()['count'], 2)
        with self.app.app_context():
            imported = Node.query.filter(Node.id > 2).order_by(Node.id).all()
            self.assertEqual([node.name for node in imported], ['A', 'C'])
            a_config, c_config = imported[0].get_config(), imported[1].get_config()
            self.assertFalse([key for key in a_config if key.startswith('__')])
            self.assertNotIn('dialer-proxy', a_config)
            self.assertEqual(c_config['__chain_links'], {'dialer': [imported[0].id]})

    def test_submitted_config_cannot_forge_internal_fields(self):
        secret_id = self.add_node(ss_config('Secret', password='top-secret'))
        node_id = self.add_node(ss_config('Public'))
        with self.app.app_context():
            group = Subscription(name='g', subscription_token='g-token', nodes=[db.session.get(Node, node_id)])
            db.session.add(group)
            db.session.commit()
        with self.app.test_client() as client:
            login(client)
            forged = ss_config('Public', __chain_links={'sources': [secret_id]}, __chain_dependencies=['Secret'])
            response = client.put(f'/api/nodes/{node_id}/config', json={'config': forged})
            self.assertEqual(response.status_code, 200)
            body = client.get('/sub/subscription/g-token').get_data(as_text=True)
        self.assertNotIn('top-secret', body)

    def test_garbage_chain_metadata_does_not_cause_500(self):
        node_id = self.add_node(ss_config('Weird', __chain_links='garbage', __chain_dependencies=5))
        other_id = self.add_node({'name': 'Relay', 'type': 'relay', 'proxies': 'not-a-list',
                                  '__chain_links': {'relay': 'x', 'dialer': [None, 'y']}})
        with self.app.app_context():
            group = Subscription(name='g', subscription_token='g-token',
                                 nodes=[db.session.get(Node, node_id), db.session.get(Node, other_id)])
            db.session.add(group)
            db.session.commit()
        with self.app.test_client() as client:
            login(client)
            self.assertEqual(client.get('/sub/subscription/g-token').status_code, 200)
            self.assertEqual(client.get('/api/nodes').status_code, 200)
            self.assertEqual(client.delete(f'/api/nodes/{node_id}').status_code, 200)


class SsrfTest(unittest.TestCase):
    def fake_dns(self, mapping):
        def getaddrinfo(host, port, *args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (mapping[host], port))]
        return getaddrinfo

    def test_rejects_non_http_and_private_destinations(self):
        with self.assertRaises(ApiError):
            app_module._fetch_subscription_content('file:///etc/passwd')
        for address in ('127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1'):
            with patch('app.socket.getaddrinfo', side_effect=lambda h, p, *a, **k: [
                    (socket.AF_INET6 if ':' in address else socket.AF_INET, socket.SOCK_STREAM, 6, '',
                     (address, p))]), \
                    patch('app.req.get', side_effect=AssertionError('must not connect')):
                with self.assertRaises(ApiError, msg=address):
                    app_module._fetch_subscription_content('http://internal.example/sub')

    def test_redirect_to_private_address_is_rejected(self):
        class Redirect:
            status_code = 302
            headers = {'Location': 'http://private.example/meta'}

            def close(self):
                pass

        dns = self.fake_dns({'public.example': '93.184.216.34', 'private.example': '10.0.0.1'})
        with patch('app.socket.getaddrinfo', side_effect=dns), \
                patch('app.req.get', return_value=Redirect()) as get:
            with self.assertRaises(ApiError) as ctx:
                app_module._fetch_subscription_content('https://public.example/sub')
        self.assertEqual(get.call_count, 1)
        self.assertEqual(get.call_args.kwargs['allow_redirects'], False)
        self.assertIn('内网', ctx.exception.message)

    def test_response_size_is_capped(self):
        class Big:
            status_code = 200
            headers = {}
            encoding = 'utf-8'

            def iter_content(self, chunk_size):
                for _ in range(100):
                    yield b'x' * (1024 * 1024)

            def close(self):
                pass

        dns = self.fake_dns({'public.example': '93.184.216.34'})
        with patch('app.socket.getaddrinfo', side_effect=dns), patch('app.req.get', return_value=Big()):
            with self.assertRaises(ApiError) as ctx:
                app_module._fetch_subscription_content('https://public.example/sub')
        self.assertIn('5 MB', ctx.exception.message)


class SubscriptionOutputTest(AppTestBase):
    def setup_user_with_duplicate_names(self):
        node_id = self.add_node(ss_config('dup'))
        inbound = {'id': 101, 'remark': 'r', 'protocol': 'vless', 'port': 1234, 'enable': True,
                   'settings': {'clients': [{'email': 'e', 'id': '00000000-0000-4000-8000-000000000001'}]},
                   'streamSettings': {'network': 'tcp', 'security': 'none'}}
        with self.app.app_context():
            backend = XuiConfig(name='b', base_url='https://p.example.test', auth_mode='token', api_token='t')
            group = Subscription(name='g', subscription_token='g-token', nodes=[db.session.get(Node, node_id)])
            user = User(username='u', subscription_token='u-token', subscriptions=[group])
            db.session.add_all([backend, group, user])
            db.session.flush()
            mapping = UserXuiClient(user_id=user.id, backend_id=backend.id, inbound_id=101, client_email='e',
                                    inbound_protocol='vless', display_name='dup', enabled=True,
                                    raw_inbound=json.dumps(inbound), raw_client=json.dumps({'email': 'e'}))
            db.session.add(mapping)
            db.session.commit()
            return mapping.id

    def test_duplicate_names_between_nodes_and_xui_clients_are_aliased(self):
        mapping_id = self.setup_user_with_duplicate_names()
        with self.app.test_client() as client:
            clash = client.get('/sub/user/u-token')
            rocket = client.get('/sub/user/u-token/shadowrocket')
        names = [proxy['name'] for proxy in yaml.safe_load(clash.data)['proxies']]
        self.assertEqual(names, ['dup', f'dup (#x{mapping_id})'])
        self.assertNotIn('__alias_suffix', clash.get_data(as_text=True))
        self.assertEqual(len(base64.b64decode(rocket.data).decode().splitlines()), 2)

    def test_cache_entry_built_before_invalidation_is_not_stored(self):
        with self.app.app_context():
            version = app_module._current_subscription_cache_version()
            app_module._invalidate_subscription_cache('concurrent write')
            app_module._store_subscription_cache('user', 1, {'body': b'stale'}, version)
            self.assertIsNone(app_module._get_subscription_cache('user', 1))
            fresh = app_module._current_subscription_cache_version()
            app_module._store_subscription_cache('user', 1, {'body': b'fresh'}, fresh)
            self.assertEqual(app_module._get_subscription_cache('user', 1)['body'], b'fresh')

    def test_disabled_subscription_group_is_refused_and_exposed_in_api(self):
        node_id = self.add_node(ss_config('n'))
        with self.app.test_client() as client:
            login(client)
            response = client.post('/api/subscriptions', json={'name': 'g', 'enabled': 'false'})
            self.assertEqual(response.status_code, 200)
            body = response.get_json()
            self.assertFalse(body['enabled'])
            sub_id, token = body['id'], body['token']
            client.post(f'/api/subscriptions/{sub_id}/nodes', json={'node_ids': [node_id]})
            listing = client.get('/api/subscriptions').get_json()
            self.assertEqual(listing[0]['enabled'], False)
            self.assertEqual(client.get(f'/sub/subscription/{token}').status_code, 404)
            response = client.put(f'/api/subscriptions/{sub_id}', json={'enabled': True})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(client.get(f'/sub/subscription/{token}').status_code, 200)


class NodeApiTest(AppTestBase):
    def test_node_list_includes_chain_without_credentials(self):
        self.add_node(ss_config('front', password='front-secret'))
        self.add_node({'name': 'relay', 'type': 'relay', 'proxies': ['front', 'back']})
        self.add_node(ss_config('chained', password='chain-secret', **{'dialer-proxy': 'front'}))
        with self.app.test_client() as client:
            login(client)
            response = client.get('/api/nodes')
        self.assertEqual(response.status_code, 200)
        text = response.get_data(as_text=True)
        self.assertNotIn('secret', text)
        chains = {item['name']: item['chain'] for item in response.get_json()}
        self.assertEqual(chains['relay'], {'proxies': ['front', 'back'], 'dialer-proxy': None})
        self.assertEqual(chains['chained'], {'proxies': None, 'dialer-proxy': 'front'})
        self.assertEqual(chains['front'], {'proxies': None, 'dialer-proxy': None})

    def test_update_node_subscription_uses_real_relation(self):
        node_id = self.add_node(ss_config('n'))
        with self.app.app_context():
            sub = Subscription(name='g', subscription_token='t')
            db.session.add(sub)
            db.session.commit()
            sub_id = sub.id
        with self.app.test_client() as client:
            login(client)
            response = client.put(f'/api/nodes/{node_id}', json={'subscription_id': sub_id})
            self.assertEqual(response.status_code, 200)
            response = client.put(f'/api/nodes/{node_id}', json={'subscription_id': 999})
            self.assertEqual(response.status_code, 400)
        with self.app.app_context():
            node = db.session.get(Node, node_id)
            self.assertEqual([s.id for s in node.subscriptions], [sub_id])
            self.assertIsNone(node.subscription_id)


class InputValidationTest(AppTestBase):
    def test_non_object_json_body_returns_400(self):
        with self.app.test_client() as client:
            login(client)
            for path in ('/api/users', '/api/subscriptions', '/api/nodes', '/api/templates'):
                response = client.post(path, json=[1, 2])
                self.assertEqual(response.status_code, 400, path)
                self.assertFalse(response.get_json()['success'])

    def test_string_false_is_false(self):
        with self.app.app_context():
            user = User(username='u', subscription_token='t', enabled=True)
            db.session.add(user)
            db.session.commit()
            user_id = user.id
        with self.app.test_client() as client:
            login(client)
            self.assertEqual(client.put(f'/api/users/{user_id}', json={'enabled': 'false'}).status_code, 200)
        with self.app.app_context():
            self.assertFalse(db.session.get(User, user_id).enabled)
        self.assertIs(app_module._build_client_payload({'email': 'a', 'enable': 'false'})['enable'], False)
        self.assertIs(app_module._parse_bool('0'), False)
        self.assertIs(app_module._parse_bool('yes'), True)

    def test_template_must_be_yaml_mapping(self):
        with self.app.test_client() as client:
            login(client)
            response = client.post('/api/templates', json={'name': 't', 'content': '- a\n- b\n'})
            self.assertEqual(response.status_code, 400)
            response = client.post('/api/templates', json={'name': 't', 'content': 'just text'})
            self.assertEqual(response.status_code, 400)
            response = client.post('/api/templates', json={'name': 't', 'content': 'proxies: []\nrules: []\n'})
            self.assertEqual(response.status_code, 200)
            response = client.post('/api/templates/import', json={'name': 't2', 'content': '[1, 2]'})
            self.assertEqual(response.status_code, 400)

    def test_safe_json_loads_returns_expected_type(self):
        self.assertEqual(app_module._safe_json_loads('[1, 2]', {}), {})
        self.assertEqual(app_module._safe_json_loads('{"a": 1}', {}), {'a': 1})
        self.assertEqual(app_module._safe_json_loads('a: 1'), {'a': 1})
        self.assertEqual(app_module._safe_json_loads('{bad', []), [])
        self.assertEqual(app_module._safe_json_loads(None), {})


if __name__ == '__main__':
    unittest.main()
