from flask import Flask

from app import app, db


def isolated_app():
    test_app = Flask(__name__)
    test_app.config.update(TESTING=True, SECRET_KEY='test', SQLALCHEMY_DATABASE_URI='sqlite://')
    db.init_app(test_app)
    for rule in app.url_map.iter_rules():
        if rule.endpoint != 'static':
            test_app.add_url_rule(rule.rule, rule.endpoint, app.view_functions[rule.endpoint], methods=rule.methods)
    for hook in app.after_request_funcs.get(None, []):
        test_app.after_request(hook)
    return test_app
