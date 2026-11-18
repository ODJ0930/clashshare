"""Resolve the live SQLite database consistently for the app and its tools."""

import argparse
import os
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
LEGACY_DATABASE = APP_DIR / 'clash_manager.db'
DEFAULT_DATABASE = APP_DIR / 'instance' / 'clash_manager.db'
DATABASE_PATH = Path(os.environ.get('CLASHSHARE_DB') or (
    LEGACY_DATABASE if LEGACY_DATABASE.is_file() and not DEFAULT_DATABASE.exists()
    else DEFAULT_DATABASE
)).expanduser().resolve()


def backup_database(destination):
    destination = Path(destination).expanduser().resolve()
    if destination.exists():
        raise FileExistsError(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_path = tempfile.mkstemp(prefix='.clashshare-backup-', dir=destination.parent)
    os.close(fd)
    try:
        with closing(sqlite3.connect(DATABASE_PATH.as_uri() + '?mode=ro', uri=True)) as source:
            with closing(sqlite3.connect(temporary_path)) as backup:
                source.backup(backup)
                if backup.execute('PRAGMA quick_check').fetchone() != ('ok',):
                    raise RuntimeError('SQLite backup validation failed')
        os.link(temporary_path, destination)
    finally:
        Path(temporary_path).unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--backup', metavar='FILE')
    args = parser.parse_args()
    if args.backup:
        backup_database(args.backup)
    else:
        print(DATABASE_PATH)
