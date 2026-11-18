#!/usr/bin/env python3
"""Back up the active database, then apply the application's schema upgrades."""

import argparse
from datetime import datetime, timezone
from pathlib import Path

from app import init_db
from storage import DATABASE_PATH, backup_database


def migrate_database(destination=None):
    if not DATABASE_PATH.is_file():
        raise SystemExit(f'未找到数据库：{DATABASE_PATH}')
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    destination = Path(destination or DATABASE_PATH.with_name(f'clash_manager.{stamp}.backup.db'))
    backup_database(destination)
    print(f'数据库备份已保存：{destination}')
    init_db()
    print('数据库迁移完成')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--backup', help='已存在的文件不会被覆盖')
    migrate_database(parser.parse_args().backup)
