#!/usr/bin/env python3
"""Apply pending versioned schema migrations (same as `python app.py migrate`).

Pending migrations always trigger an automatic backup to instance/backups/
(the newest 10 are kept). `--backup FILE` additionally writes a copy to FILE first.
"""

import argparse
import sys

from app import init_db
from storage import DATABASE_PATH, backup_database


def migrate_database(destination=None):
    if not DATABASE_PATH.is_file():
        raise SystemExit(f'未找到数据库：{DATABASE_PATH}')
    if destination:
        backup_database(destination)
        print(f'数据库备份已保存：{destination}')
    result = init_db()
    print(f"数据库迁移完成：v{result.get('from_version')} -> v{result.get('to_version')}"
          + (f"，自动备份：{result['backup']}" if result.get('backup') else ''))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--backup', help='额外备份到该文件（已存在的文件不会被覆盖）')
    migrate_database(parser.parse_args().backup)
    sys.exit(0)
