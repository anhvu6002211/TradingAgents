"""Local SQLite lifecycle. No client-supplied paths, plugins or migrations."""
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

APP_ID = 1414548785
VERSION = 1


def location() -> Path:
    base = Path(os.environ['LOCALAPPDATA'])
    if not base.is_absolute() or base.drive.startswith('\\\\'):
        raise ValueError('Local absolute path required')
    path = base / 'TradingAgentsMemory' / 'projects' / 'tradingagents' / 'memory.sqlite3'
    for item in (path, *path.parents):
        if item.is_symlink() or item.is_junction():
            raise ValueError('Storage links are not permitted')
    if Path(__file__).resolve().parents[1] in path.resolve().parents:
        raise ValueError('Database must be outside the repository')
    return path


def _check(db):
    if (db.execute('PRAGMA application_id').fetchone()[0] != APP_ID or
            db.execute('PRAGMA user_version').fetchone()[0] != VERSION):
        raise ValueError('Wrong database or unsupported schema')


@contextmanager
def connect(path: Path, *, writer=False, initialize=False):
    mode = 'rwc' if initialize else ('rw' if writer else 'ro')
    db = sqlite3.connect(path.as_uri() + '?mode=' + mode, uri=True, timeout=4, isolation_level=None)
    try:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA temp_store=MEMORY')
        if not initialize:
            _check(db)
        if not writer:
            db.execute('PRAGMA query_only=ON')
        yield db
    finally:
        db.close()


def initialize(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    # Never adopt an unrelated database or erase an incomplete migration.
    if path.exists():
        with connect(path) as db:
            _check(db)
        return
    with connect(path, writer=True, initialize=True) as db:
        if db.execute('PRAGMA journal_mode=WAL').fetchone()[0] != 'wal':
            raise RuntimeError('WAL unavailable')
        script = (Path(__file__).parent / 'migrations' / '001_initial.sql').read_text(encoding='utf-8')
        db.executescript('BEGIN IMMEDIATE;\n' + script + '\nCOMMIT;')
        _check(db)


@contextmanager
def transaction(db, *, write=False):
    db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise
