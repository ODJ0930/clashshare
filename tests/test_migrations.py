"""版本化迁移、SQLite PRAGMA、同步锁与 CLI 行为的回归测试。"""
import json
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from flask import Flask

import app as app_module
from app import LATEST_SCHEMA_VERSION, SchemaOutdatedError, db, run_migrations

LEGACY_SCHEMA = """
CREATE TABLE users (
    id INTEGER PRIMARY KEY, username VARCHAR(80) NOT NULL UNIQUE, password_hash VARCHAR(255) NOT NULL,
    subscription_token VARCHAR(64) NOT NULL UNIQUE, enabled BOOLEAN, created_at DATETIME
);
CREATE TABLE subscriptions (
    id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, subscription_token VARCHAR(64) NOT NULL UNIQUE,
    created_at DATETIME
);
CREATE TABLE nodes (
    id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL, original_name VARCHAR(100), protocol VARCHAR(20) NOT NULL,
    config TEXT NOT NULL, subscription_id INTEGER, "order" INTEGER, created_at DATETIME
);
CREATE TABLE xui_configs (
    id INTEGER PRIMARY KEY, base_url VARCHAR(255) NOT NULL, auth_mode VARCHAR(20) NOT NULL, username VARCHAR(120),
    password VARCHAR(255), api_token TEXT, verify_ssl BOOLEAN, timeout INTEGER, updated_at DATETIME
);
CREATE TABLE user_xui_clients (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, backend_id INTEGER NOT NULL, inbound_id INTEGER NOT NULL,
    client_email VARCHAR(255) NOT NULL, enabled BOOLEAN, traffic_up BIGINT, traffic_down BIGINT,
    traffic_used BIGINT, raw_inbound TEXT
);
"""


def migration_app(database_path):
    test_app = Flask(__name__)
    test_app.config.update(TESTING=True, SECRET_KEY='m', SQLALCHEMY_DATABASE_URI=f'sqlite:///{database_path}')
    db.init_app(test_app)
    return test_app


class MigrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='clashshare-migration-'))
        self.db_path = self.tmp / 'clash_manager.db'
        self.backup_dir = self.tmp / 'backups'

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def create_legacy_database(self):
        conn = sqlite3.connect(self.db_path)
        conn.executescript(LEGACY_SCHEMA)
        conn.execute("INSERT INTO users VALUES (1, 'alice', 'hash', 'tok', 1, NULL)")
        conn.execute("INSERT INTO xui_configs VALUES (1, 'https://panel.example.test/panel', 'token', NULL, NULL,"
                     " 't', 1, 15, NULL)")
        inbound = {'id': 101, 'protocol': 'vless', 'clientStats': [{'email': 'bob'}],
                   'settings': json.dumps({'clients': [{'email': 'alice-u1-in101', 'id': 'a'},
                                                       {'email': 'bob-u2-in101', 'id': 'secret-b'}]})}
        conn.execute("INSERT INTO user_xui_clients VALUES (1, 1, 1, 101, 'alice-u1-in101', 1, 100, 50, 150, ?)",
                     (json.dumps(inbound),))
        conn.commit()
        conn.close()

    def test_legacy_database_is_backed_up_detected_and_migrated(self):
        self.create_legacy_database()
        test_app = migration_app(self.db_path)
        with test_app.app_context(), patch('app._migration_backup_dir', return_value=self.backup_dir):
            result = run_migrations()
            self.assertEqual(result['from_version'], 0)
            self.assertEqual(result['to_version'], LATEST_SCHEMA_VERSION)
            self.assertEqual(result['applied'], [1, 2, 3])
            backups = list(self.backup_dir.glob('clash_manager-*-v0.db'))
            self.assertEqual(len(backups), 1)
            # 备份保留了迁移前结构（含被删除的 password_hash 列）
            with sqlite3.connect(backups[0]) as backup:
                self.assertIn('password_hash', [row[1] for row in backup.execute('PRAGMA table_info(users)')])

            with db.engine.connect() as conn:
                user_columns = app_module._table_columns(conn, 'users')
                self.assertNotIn('password_hash', user_columns)
                self.assertIn('legacy_slug_enabled', user_columns)
                self.assertIn('enabled', app_module._table_columns(conn, 'subscriptions'))
                self.assertIn('public_host', app_module._table_columns(conn, 'xui_configs'))
                row = conn.exec_driver_sql(
                    'SELECT last_seen_up, last_seen_down, raw_inbound FROM user_xui_clients').one()
            self.assertEqual((row[0], row[1]), (100, 50))
            cached = json.loads(row[2])
            self.assertNotIn('clientStats', cached)
            self.assertEqual([c['email'] for c in cached['settings']['clients']], ['alice-u1-in101'])
            self.assertEqual(app_module.get_schema_version(), LATEST_SCHEMA_VERSION)

            again = run_migrations()
            self.assertEqual(again['applied'], [])
            self.assertEqual(len(list(self.backup_dir.glob('*.db'))), 1)
            db.engine.dispose()

    def test_current_unversioned_database_gets_baseline_without_reapplying(self):
        test_app = migration_app(self.db_path)
        with test_app.app_context():
            db.create_all()  # 当前模型结构，但没有 schema_version 表（等同于已升级过的生产库）
            with patch('app._migration_backup_dir', return_value=self.backup_dir):
                result = run_migrations()
            self.assertEqual(result['from_version'], 2)
            self.assertEqual(result['applied'], [3])
            self.assertEqual(app_module.get_schema_version(), LATEST_SCHEMA_VERSION)
            db.engine.dispose()

    def test_fresh_database_is_marked_latest(self):
        test_app = migration_app(self.db_path)
        with test_app.app_context():
            result = run_migrations()
            self.assertEqual(result['to_version'], LATEST_SCHEMA_VERSION)
            self.assertEqual(app_module.require_current_schema(), LATEST_SCHEMA_VERSION)
            db.engine.dispose()
        self.assertFalse(self.backup_dir.exists())

    def test_outdated_schema_is_reported_not_crashing(self):
        self.create_legacy_database()
        test_app = migration_app(self.db_path)
        with test_app.app_context():
            with self.assertRaises(SchemaOutdatedError):
                app_module.require_current_schema()
            db.engine.dispose()

    def test_sync_cli_exits_non_zero_when_schema_behind(self):
        with patch('app.require_current_schema', side_effect=SchemaOutdatedError('behind')), \
                patch('app.run_xui_sync_once') as run_sync, patch('app._configure_cli_logging'):
            self.assertEqual(app_module.main(['sync-xui']), 3)
            run_sync.assert_not_called()

    def test_sqlite_connections_use_wal_and_busy_timeout(self):
        test_app = migration_app(self.db_path)
        with test_app.app_context():
            with db.engine.connect() as conn:
                self.assertEqual(conn.exec_driver_sql('PRAGMA journal_mode').scalar().lower(), 'wal')
                self.assertGreaterEqual(conn.exec_driver_sql('PRAGMA busy_timeout').scalar(), 15000)
            db.engine.dispose()


class SyncLockTest(unittest.TestCase):
    def test_only_one_sync_runner_at_a_time(self):
        tmp = Path(tempfile.mkdtemp(prefix='clashshare-lock-'))
        try:
            lock_path = tmp / 'sync.lock'
            with app_module._exclusive_sync_lock(lock_path) as acquired:
                self.assertTrue(acquired)
                with patch('app._refresh_managed_clients') as refresh:
                    self.assertIsNone(app_module.run_xui_sync_once(lock_path))
                    refresh.assert_not_called()
            with patch('app._refresh_managed_clients', return_value={'errors': 0}) as refresh, \
                    patch.object(app_module.db.session, 'remove'):
                self.assertEqual(app_module.run_xui_sync_once(lock_path), {'errors': 0})
                refresh.assert_called_once()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_sync_interval_has_minimum(self):
        with patch.dict('os.environ', {'CLASHSHARE_SYNC_INTERVAL': '5'}):
            self.assertEqual(app_module._sync_interval_seconds(), 30)
        with patch.dict('os.environ', {'CLASHSHARE_SYNC_INTERVAL': 'abc'}):
            self.assertEqual(app_module._sync_interval_seconds(), 120)


if __name__ == '__main__':
    unittest.main()
