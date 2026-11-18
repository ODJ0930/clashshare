"""登录、会话、CSRF、3x-ui 凭据与 HTTP 会话复用相关回归测试。"""
import os
import unittest
from unittest.mock import patch

import app as app_module
from app import XuiApiError, db
from models import Admin, XuiConfig
from test_support import TEST_CSRF_TOKEN, isolated_app, login


class AuthTestBase(unittest.TestCase):
    def setUp(self):
        self.app = isolated_app()
        app_module._login_failures.clear()
        with self.app.app_context():
            db.create_all()

    def tearDown(self):
        app_module._login_failures.clear()
        with self.app.app_context():
            db.session.remove()
            db.drop_all()


class CsrfTest(AuthTestBase):
    def test_api_write_requires_matching_csrf_token(self):
        with self.app.test_client() as client:
            login(client)
            response = client.post('/api/users', json={'username': 'a'}, headers={'X-CSRF-Token': 'wrong'})
            self.assertEqual(response.status_code, 403)
            self.assertEqual(response.get_json(), {'success': False, 'message': '页面已过期，请刷新后重试'})
            response = client.post('/api/users', json={'username': 'a'}, headers={'X-CSRF-Token': ''})
            self.assertEqual(response.status_code, 403)
            response = client.post('/api/users', json={'username': 'a'})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(client.get('/api/users').status_code, 200)

    def test_cross_origin_write_rejected(self):
        with self.app.test_client() as client:
            login(client)
            response = client.post('/api/users', json={'username': 'a'},
                                   headers={'Origin': 'https://evil.example'})
            self.assertEqual(response.status_code, 403)
            response = client.post('/api/users', json={'username': 'b'},
                                   headers={'Referer': 'https://evil.example/page'})
            self.assertEqual(response.status_code, 403)
            response = client.post('/api/users', json={'username': 'c'},
                                   headers={'Origin': 'http://localhost'})
            self.assertEqual(response.status_code, 200)

    def test_unauthenticated_api_returns_401_json(self):
        with self.app.test_client() as client:
            for response in (client.get('/api/users'), client.post('/api/users', json={})):
                self.assertEqual(response.status_code, 401)
                self.assertEqual(response.get_json(), {'success': False, 'message': '请重新登录'})

    def test_csrf_token_jinja_global(self):
        self.assertIn('csrf_token', self.app.jinja_env.globals)
        with self.app.test_request_context('/'):
            from flask import session
            token = app_module.csrf_token()
            self.assertEqual(token, session['csrf_token'])
            self.assertEqual(app_module.csrf_token(), token)


class LoginTest(AuthTestBase):
    def create_admin(self, password='correct-horse-battery'):
        from werkzeug.security import generate_password_hash
        with self.app.app_context():
            admin = Admin(username='root', password_hash=generate_password_hash(password, method='pbkdf2:sha256'))
            db.session.add(admin)
            db.session.commit()

    def csrf_from_login_page(self, client):
        with client.session_transaction() as session:
            session['csrf_token'] = TEST_CSRF_TOKEN  # GET /login 会生成；这里避免依赖模板内容
        return TEST_CSRF_TOKEN

    def test_login_requires_csrf_and_rate_limits(self):
        self.create_admin()
        with self.app.test_client() as client:
            response = client.post('/login', json={'username': 'root', 'password': 'x'})
            self.assertEqual(response.status_code, 403)  # 尚无会话 token

            self.csrf_from_login_page(client)
            for _ in range(5):
                response = client.post('/login', json={'username': 'root', 'password': 'wrong'})
                self.assertEqual(response.status_code, 401)
            response = client.post('/login', json={'username': 'root', 'password': 'correct-horse-battery'})
            self.assertEqual(response.status_code, 429)
            self.assertIn('message', response.get_json())

    def test_successful_login_sets_auth_version(self):
        self.create_admin()
        with self.app.test_client() as client:
            self.csrf_from_login_page(client)
            response = client.post('/login', json={'username': 'root', 'password': 'correct-horse-battery'})
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.get_json()['success'])
            with client.session_transaction() as session:
                self.assertIn('auth_ver', session)
                new_token = session['csrf_token']
            self.assertEqual(client.get('/api/stats').status_code, 200)
            response = client.post('/api/users', json={'username': 'x'}, headers={'X-CSRF-Token': new_token})
            self.assertEqual(response.status_code, 200)

    def test_unknown_user_gets_same_failure(self):
        with self.app.test_client() as client:
            self.csrf_from_login_page(client)
            response = client.post('/login', json={'username': 'nobody', 'password': 'whatever'})
            self.assertEqual(response.status_code, 401)
            self.assertEqual(response.get_json()['message'], '用户名或密码错误')

    def test_password_change_invalidates_other_sessions(self):
        with self.app.test_client() as first, self.app.test_client() as second:
            login(first, password='admin-password-123')
            login(second)
            response = first.post('/api/admin/change-password', json={
                'current_password': 'admin-password-123', 'new_password': 'another-password-456'})
            self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
            self.assertEqual(first.get('/api/stats').status_code, 200)
            self.assertEqual(second.get('/api/stats').status_code, 401)

    def test_deleted_admin_session_rejected(self):
        with self.app.test_client() as client:
            admin_id = login(client)
            with self.app.app_context():
                db.session.delete(db.session.get(Admin, admin_id))
                db.session.commit()
            self.assertEqual(client.get('/api/stats').status_code, 401)

    def test_logout_is_post_only(self):
        with self.app.test_client() as client:
            login(client)
            response = client.get('/logout')
            self.assertEqual(response.status_code, 302)
            self.assertEqual(client.get('/api/stats').status_code, 200)
            response = client.post('/logout', headers={'X-CSRF-Token': 'wrong'})
            self.assertEqual(response.status_code, 403)
            response = client.post('/logout')
            self.assertEqual(response.get_json(), {'success': True})
            self.assertEqual(client.get('/api/stats').status_code, 401)


class ServeGuardTest(unittest.TestCase):
    def test_serve_refuses_without_secret_key(self):
        env = {key: value for key, value in os.environ.items() if key != 'SECRET_KEY'}
        with patch.dict(os.environ, env, clear=True), patch('app.init_db') as init_db:
            with self.assertRaises(SystemExit):
                app_module.serve_main()
            init_db.assert_not_called()


class FakeResponse:
    def __init__(self, status_code=200, payload=None, content_type='application/json'):
        self.status_code = status_code
        self.ok = status_code < 400
        self._payload = payload
        self.headers = {'Content-Type': content_type}
        self.text = '' if payload is None else str(payload)

    def json(self):
        if self._payload is None:
            raise ValueError('not json')
        return self._payload


class FakeSession:
    instances = []
    status_responses = []

    def __init__(self):
        self.headers = {}
        self.logins = 0
        FakeSession.instances.append(self)

    def post(self, url, **_kwargs):
        self.logins += 1
        return FakeResponse(200, {'success': True})

    def get(self, url, **_kwargs):
        return FakeResponse(200, {'success': True, 'obj': 'csrf'})

    def request(self, method, url, **_kwargs):
        return FakeSession.status_responses.pop(0)

    def close(self):
        pass


class XuiHttpSessionTest(unittest.TestCase):
    def setUp(self):
        self.app = isolated_app()
        app_module._xui_session_cache.clear()
        FakeSession.instances = []
        with self.app.app_context():
            db.create_all()
            backend = XuiConfig(name='b', base_url='https://panel.example.test', auth_mode='password',
                                username='u', password='p')
            db.session.add(backend)
            db.session.commit()
            self.backend_id = backend.id

    def tearDown(self):
        app_module._xui_session_cache.clear()
        with self.app.app_context():
            db.session.remove()
            db.drop_all()

    def test_logged_in_session_is_reused_and_relogin_on_401(self):
        ok = {'success': True, 'obj': {}}
        FakeSession.status_responses = [FakeResponse(200, ok), FakeResponse(200, ok),
                                        FakeResponse(401, {'success': False}), FakeResponse(200, ok)]
        with self.app.app_context(), patch('app.req.Session', FakeSession):
            app_module._xui_request('GET', '/panel/api/server/status', config_id=self.backend_id)
            app_module._xui_request('GET', '/panel/api/server/status', config_id=self.backend_id)
            self.assertEqual(len(FakeSession.instances), 1)
            app_module._xui_request('GET', '/panel/api/server/status', config_id=self.backend_id)
        self.assertEqual(len(FakeSession.instances), 2)
        self.assertEqual(FakeSession.status_responses, [])

    def test_changed_credentials_use_new_session(self):
        ok = {'success': True, 'obj': {}}
        FakeSession.status_responses = [FakeResponse(200, ok), FakeResponse(200, ok)]
        with self.app.app_context(), patch('app.req.Session', FakeSession):
            app_module._xui_request('GET', '/x', config_id=self.backend_id)
            db.session.get(XuiConfig, self.backend_id).password = 'changed'
            db.session.commit()
            app_module._xui_request('GET', '/x', config_id=self.backend_id)
        self.assertEqual(len(FakeSession.instances), 2)
        self.assertEqual(len(app_module._xui_session_cache), 1)


class DraftCredentialTest(unittest.TestCase):
    def setUp(self):
        self.app = isolated_app()
        with self.app.app_context():
            db.create_all()
            backend = XuiConfig(name='saved', base_url='https://panel.example.test', auth_mode='token',
                                api_token='stored-secret')
            db.session.add(backend)
            db.session.commit()
            self.backend_id = backend.id

    def tearDown(self):
        with self.app.app_context():
            db.session.remove()
            db.drop_all()

    def test_changed_base_url_does_not_reuse_stored_token(self):
        seen = []

        def fake_request(config, method, path, **_kwargs):
            app_module._validate_xui_config_ready(config)
            seen.append((config.base_url, config.api_token))
            return {'success': True, 'obj': {}}

        with self.app.test_client() as client:
            login(client)
            with patch('app._xui_request_with_config', side_effect=fake_request):
                response = client.post('/api/xui/backends/test-draft', json={
                    'backend_id': self.backend_id, 'base_url': 'https://attacker.example'})
                self.assertFalse(response.get_json()['success'])
                self.assertEqual(seen, [])

                response = client.post('/api/xui/backends/test-draft', json={
                    'backend_id': self.backend_id, 'base_url': 'https://panel.example.test/'})
                self.assertTrue(response.get_json()['success'])
                self.assertEqual(seen, [('https://panel.example.test', 'stored-secret')])

                response = client.post('/api/xui/backends/test-draft', json={
                    'backend_id': self.backend_id, 'base_url': 'https://new.example', 'api_token': 'new'})
                self.assertTrue(response.get_json()['success'])
                self.assertEqual(seen[-1], ('https://new.example', 'new'))


class ErrorSanitizationTest(unittest.TestCase):
    def test_connection_errors_do_not_leak_details(self):
        import requests
        with self.assertRaises(XuiApiError) as ctx:
            app_module._raise_xui_connection_error(
                requests.ConnectionError('HTTPSConnectionPool(host=10.0.0.5, port=2053): secret-path'))
        self.assertNotIn('10.0.0.5', ctx.exception.message)


if __name__ == '__main__':
    unittest.main()
