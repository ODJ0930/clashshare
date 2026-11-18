from flask import Flask
from flask.testing import FlaskClient

from app import app, db

TEST_CSRF_TOKEN = 'test-csrf-token'


class CsrfTestClient(FlaskClient):
    """测试客户端：非 GET 请求自动带上 X-CSRF-Token（与 login() 写入会话的 token 一致）。"""

    def open(self, *args, **kwargs):
        headers = kwargs.pop('headers', None) or {}
        if isinstance(headers, dict):
            headers = dict(headers)
            headers.setdefault('X-CSRF-Token', TEST_CSRF_TOKEN)
        kwargs['headers'] = headers
        return super().open(*args, **kwargs)


def isolated_app():
    test_app = Flask(__name__, template_folder=app.template_folder, root_path=app.root_path)
    test_app.config.update(TESTING=True, SECRET_KEY='test', SQLALCHEMY_DATABASE_URI='sqlite://')
    db.init_app(test_app)
    for rule in app.url_map.iter_rules():
        if rule.endpoint != 'static':
            test_app.add_url_rule(rule.rule, rule.endpoint, app.view_functions[rule.endpoint], methods=rule.methods)
    for hook in app.before_request_funcs.get(None, []):
        test_app.before_request(hook)
    for hook in app.after_request_funcs.get(None, []):
        test_app.after_request(hook)
    for code_map in app.error_handler_spec.get(None, {}).values():
        for exc_class, handler in code_map.items():
            test_app.register_error_handler(exc_class, handler)
    test_app.jinja_env.globals.update(app.jinja_env.globals)
    test_app.test_client_class = CsrfTestClient
    return test_app


def login(client, username='admin', password='admin-password-123'):
    """在测试数据库中确保存在管理员，并把有效的登录会话（含 auth_ver / CSRF）写入客户端。"""
    from models import Admin
    from app import _admin_auth_version

    with client.application.app_context():
        admin = Admin.query.filter_by(username=username).first()
        if admin is None:
            from werkzeug.security import generate_password_hash
            admin = Admin(username=username)
            # 测试环境的 Python 可能缺少 hashlib.scrypt，统一使用 pbkdf2。
            admin.password_hash = generate_password_hash(password, method='pbkdf2:sha256')
            db.session.add(admin)
            db.session.commit()
        admin_id = admin.id
        auth_ver = _admin_auth_version(admin)
    with client.session_transaction() as session:
        session['admin_id'] = admin_id
        session['username'] = username
        session['auth_ver'] = auth_ver
        session['csrf_token'] = TEST_CSRF_TOKEN
    return admin_id
