import unittest
from unittest.mock import patch

from app import db
from models import Node, Subscription, User
from test_support import isolated_app


class SubscriptionCredentialTests(unittest.TestCase):
    def test_rotation_revokes_canonical_and_legacy_credentials_with_warm_cache(self):
        app = isolated_app()
        with app.app_context():
            db.create_all()
            node = Node(name='test', protocol='ss')
            node.set_config({'name': 'test', 'type': 'ss', 'server': 'example.test',
                             'port': 443, 'cipher': 'aes-128-gcm', 'password': 'test'})
            group = Subscription(name='group', nodes=[node], subscription_token='group-token',
                                 custom_slug='group-legacy', legacy_slug_enabled=True)
            user = User(username='test', subscriptions=[group], subscription_token='user-token',
                        custom_slug='user-legacy', legacy_slug_enabled=True)
            db.session.add(user)
            db.session.commit()
            user_id, group_id = user.id, group.id

        with app.test_client() as client, patch('app._xui_request', side_effect=AssertionError):
            with client.session_transaction() as session:
                session['admin_id'] = 1
            for kind, resource, entity_id in (('user', 'users', user_id),
                                              ('subscription', 'subscriptions', group_id)):
                stem = 'user' if kind == 'user' else 'group'
                paths = [f'/sub/{kind}/{stem}-{suffix}' for suffix in ('token', 'legacy')]
                for path in paths:
                    self.assertEqual(client.get(path).status_code, 200)
                rotated = client.post(f'/api/{resource}/{entity_id}/regenerate-token').get_json()
                for path in paths:
                    self.assertEqual(client.get(path).status_code, 404)
                    if kind == 'user':
                        self.assertEqual(client.get(path + '/shadowrocket').status_code, 404)
                response = client.get(f"/sub/{kind}/{rotated['token']}")
                self.assertEqual(response.status_code, 200)
                self.assertIn('private', response.headers['Cache-Control'])

    def test_custom_link_can_be_replaced_and_explicitly_reenabled(self):
        app = isolated_app()
        with app.app_context():
            db.create_all()
            node = Node(name='test', protocol='ss')
            node.set_config({'name': 'test', 'type': 'ss', 'server': 'example.test',
                             'port': 443, 'cipher': 'aes-128-gcm', 'password': 'test'})
            group = Subscription(name='group', nodes=[node], subscription_token='group-token')
            user = User(username='test', subscriptions=[group], subscription_token='user-token',
                        custom_slug='old-alias', legacy_slug_enabled=False)
            other_user = User(username='other', subscription_token='other-token')
            db.session.add_all([user, other_user])
            db.session.commit()
            user_id = user.id

        with app.test_client() as client:
            with client.session_transaction() as session:
                session['admin_id'] = 1
            api = f'/api/users/{user_id}'
            root = '/sub/user/'
            self.assertEqual(client.get(root + 'old-alias').status_code, 404)
            self.assertEqual(client.put(api, json={'custom_slug': 'old-alias'}).status_code, 200)
            self.assertEqual(client.get(root + 'old-alias').status_code, 404)
            self.assertEqual(client.put(api, json={'custom_slug_enabled': True}).status_code, 200)
            self.assertEqual(client.get(root + 'old-alias').status_code, 200)
            self.assertEqual(client.put(api, json={'custom_slug': 'next-alias'}).status_code, 200)
            self.assertEqual(client.get(root + 'old-alias').status_code, 404)
            self.assertEqual(client.get(root + 'next-alias').status_code, 200)
            self.assertEqual(client.get(root + 'next-alias/shadowrocket').status_code, 200)
            self.assertEqual(client.get(root + 'user-token').status_code, 200)
            self.assertEqual(client.put(api, json={'custom_slug': 'other-token'}).status_code, 400)
            self.assertEqual(client.put(api, json={'custom_slug_enabled': False}).status_code, 200)
            self.assertEqual(client.get(root + 'next-alias').status_code, 404)
            self.assertEqual(client.get(root + 'user-token').status_code, 200)
