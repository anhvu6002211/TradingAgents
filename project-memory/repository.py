"""Data-only API shared by the read-only and writer MCP processes."""
from hashlib import sha256
from datetime import datetime, timezone

from jsonschema import Draft202012Validator
import json

from database import connect, transaction
from permissions import authorize, can_revise, WRITE
from search import index_record, project_state, search
from validation import DETAILS, SCHEMAS, pack, safe_output, validate_record

VALIDATORS = {key: Draft202012Validator(schema) for key, schema in SCHEMAS.items()}


def _get(db, record_id):
    row = db.execute('SELECT * FROM memory_records WHERE id=?', (record_id,)).fetchone()
    if row is None:
        raise LookupError('Unknown id')
    return row


def _read(db, record_id):
    record = dict(_get(db, record_id))
    table = DETAILS[record['kind']][0]
    row = db.execute(f'SELECT * FROM {table} WHERE record_id=?', (record_id,)).fetchone()
    if row is None:
        raise LookupError('Incomplete record')
    data = {k: row[k] for k in row.keys() if k not in ('record_id', 'kind') and row[k] is not None}
    for key in data:
        if key.endswith('_json'):
            data[key] = json.loads(data[key])
    del record['content_hash']
    record['data'] = data
    record['historical'] = True
    return record


def _receipt(row, duplicate=False):
    return {'id': row['id'], 'version': row['version'], 'created_at': row['created_at'],
            'verification_status': row['verification_status'], 'duplicate': duplicate}


def _save(db, args, update=False):
    kind = args['kind']
    previous_id = args.get('id')
    version = 1
    if update:
        old = _get(db, previous_id)
        can_revise(old, kind, args['expected_version'])
        version = old['version'] + 1
    canonical = {k: v for k, v in args.items() if k not in ('id', 'expected_version')}
    digest = sha256(pack(canonical).encode('utf-8')).hexdigest()
    existing = db.execute("SELECT * FROM memory_records WHERE lifecycle='active' AND content_hash=?",
                          (digest,)).fetchone()
    if existing is not None:
        if update and existing['id'] != previous_id:
            raise ValueError('Duplicate record')
        return _receipt(existing, duplicate=True)
    if update:
        db.execute("UPDATE memory_records SET lifecycle='superseded' WHERE id=?", (previous_id,))
        db.execute('DELETE FROM memory_fts WHERE rowid=?', (previous_id,))
    actor = 'local-writer'
    new_id = db.execute('''INSERT INTO memory_records
        (kind,title,summary,source_type,source_ref,created_by,version,supersedes_id,git_branch,git_commit,content_hash)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)''',
        (kind, args['title'], args['summary'], args['source_type'], args['source_ref'], actor,
         version, previous_id, args.get('git_branch'), args.get('git_commit'), digest)).lastrowid
    table, required, optional = DETAILS[kind]
    data = args['data']
    columns = [c for c in (required + ' ' + optional).split() if c in data]
    values = [pack(data[c]) if c.endswith('_json') else data[c] for c in columns]
    if kind == 'error':
        columns.append('last_seen_at')
        values.append(datetime.now(timezone.utc).isoformat())
    # Identifiers here come exclusively from DETAILS, not user-supplied field names.
    sql = f"INSERT INTO {table}(record_id,{','.join(columns)}) VALUES(?,{','.join('?' for _ in columns)})"
    db.execute(sql, [new_id, *values])
    index_record(db, new_id, args)
    action = 'update' if update else ('checkpoint' if kind == 'checkpoint' else 'save')
    db.execute('''INSERT INTO audit_log(record_id,action,actor,previous_version,new_version)
                  VALUES(?,?,?,?,?)''', (new_id, action, actor, version-1 if update else None, version))
    return _receipt(_get(db, new_id))


class Memory:
    def __init__(self, path, *, writer=False):
        self.path = path
        self.writer = writer

    def call(self, tool, args):
        authorize(self.writer, tool)
        if not VALIDATORS[tool].is_valid(args):
            raise ValueError('Invalid request')
        write = tool in WRITE
        if write:
            if tool == 'memory_checkpoint':
                args = {**args, 'kind': 'checkpoint'}
            validate_record(args)
        # Read calls always use mode=ro, including in writer processes.
        with connect(self.path, writer=write) as db, transaction(db, write=write):
            if tool == 'memory_read':
                result = _read(db, args['id'])
            elif tool == 'memory_search':
                result = search(db, **args)
            elif tool == 'memory_get_project_state':
                result = project_state(db)
            elif write:
                result = _save(db, args, update=tool == 'memory_update')
            else:
                raise PermissionError('Unknown tool')
            safe_output(result)
            if len(pack(result)) > 4800:
                raise ValueError('Output too large')
            return result
