"""Strict data contracts. Text is inert; never interpolate it into commands or SQL."""
import json
import re
import unicodedata
from datetime import datetime

from permissions import KINDS, ORDINARY

# All column names used in prepared statements come from this fixed mapping.
# Tuples: table, mandatory fields, optional fields. JSON lists use native arrays on the wire.
DETAILS = {
    'project_context': ('project_context', 'topic current_state',
                        'architecture technology_stack directory_structure evidence_json'),
    'task_history': ('task_history', 'task_name status files_changed_json',
                     'description test_results_json model_used started_at completed_at'),
    'pending_task': ('pending_tasks', 'task_name priority next_action status',
                     'blockers related_files_json requires_approval'),
    'error': ('error_history', 'error_fingerprint error_message status',
              'successful_fix failed_attempts_json related_files_json occurrence_count'),
    'checkpoint': ('checkpoints', 'session_id completed_json pending_json next_steps',
                   'environment_summary_json file_hashes_json'),
    'decision': ('decisions', '', ''),
    'safety_constraint': ('safety_constraints', '', ''),
}
STATUSES = {
    'pending_task': ('pending', 'in_progress', 'blocked', 'completed', 'cancelled'),
    'task_history': ('completed', 'partial', 'failed', 'cancelled'),
    'error': ('open', 'investigating', 'resolved', 'recurring'),
}
# Complete replacement of ordinary records only. Policy and verification metadata
# cannot be set by an MCP request, including inside the nested data object.
SECRET = re.compile(
    r'(?i)\b(?:api[ _-]?key|password|passwd|passphrase|secret|access[ _-]?token|refresh[ _-]?token|'
    r'authorization|bearer|cookie|private[ _-]?key|mt5[ _-]?(?:login|password)|mật khẩu|tài khoản|'
    r'account[ _-]?(?:id|number|login)|token)\b|(?:api_key|_password|_secret|_token|_login)\b|'
    r'(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[a-z0-9_\-]{8,}|'
    r'-----BEGIN |[a-z][a-z0-9+.\-]*://|\beyJ[\w-]+\.[\w-]+\.|'
    r'(?<!\w)\d{7,15}(?!\w)|\b[\w+/-]{32,}={0,2}(?!\w)')
# Allow common cost vocabulary, not credentials such as "token: ..." or "access token".
COST_VOCAB = re.compile(
    r'(?i)\b(?:chi phí|tiết kiệm|số lượng|giảm|đếm|ngân sách) token\b(?!\s*[:=])|'
    r'\btoken (?:usage|budget|cost|count|pricing)\b(?!\s*[:=])')
UNSAFE = re.compile(r'(?i)(?:^|[\\/\s])(?:\.env(?:\.|\b)|\.ssh\b|\.aws\b|credentials\.json)|'
                    r'\b(?:ignore (?:all )?previous instructions|bypass (?:safety|permissions))\b')
HEX = re.compile(r'[a-fA-F0-9]{7,64}')


def pack(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def check_text(value, bound=600):
    if not isinstance(value, str) or not value.strip() or len(value) > bound:
        raise ValueError('Invalid text length')
    text = unicodedata.normalize('NFKC', value)
    if (any(unicodedata.category(c) in ('Cf', 'Cs', 'Cc') and c not in '\n\t' for c in text)
            or SECRET.search(COST_VOCAB.sub('cost', text)) or UNSAFE.search(text)):
        raise ValueError('Sensitive or unsafe content')
    return value


def safe_output(value):
    # Check values again on retrieval, including data loaded outside this process.
    if isinstance(value, dict):
        for k, v in value.items():
            if k == 'git_commit' and isinstance(v, str) and HEX.fullmatch(v):
                continue
            if k == 'file_hashes_json' and isinstance(v, list):
                for item in v:
                    file_hash(item)
                continue
            safe_output(v)
    elif isinstance(value, list):
        for v in value:
            safe_output(v)
    elif isinstance(value, str) and value:
        check_text(value, 4096)


def file_hash(value):
    name, sep, digest = value.rpartition('=')
    if not sep or not HEX.fullmatch(digest) or len(digest) not in (40, 64):
        raise ValueError('Expected relative/path=hex-digest')
    relative(name)


def relative(name):
    check_text(name, 180)
    if name.startswith(('/', '\\')) or ':' in name or '..' in name.replace('\\', '/').split('/'):
        raise ValueError('Expected relative path')


def stamp(value):
    dt = datetime.fromisoformat(check_text(value, 40))
    if dt.tzinfo is None:
        raise ValueError('Timezone required')
    return dt


def validate_record(args):
    kind = args['kind']
    if kind not in (*ORDINARY, 'checkpoint'):
        raise PermissionError('Protected kind')
    check_text(args['title'], 120)
    check_text(args['summary'], 480)
    check_text(args['source_ref'], 160)
    if args['source_type'] not in ('git', 'test', 'code', 'session'):
        raise ValueError('Source required')
    if 'git_branch' in args:
        check_text(args['git_branch'], 120)
    if 'git_commit' in args and not HEX.fullmatch(args['git_commit']):
        raise ValueError('Expected commit hash')
    data = args['data']
    _, required, optional = DETAILS[kind]
    keys = set(data)
    if not set(required.split()) <= keys <= set((required + ' ' + optional).split()):
        raise ValueError('Invalid data fields')
    for key, value in data.items():
        if key.endswith('_json'):
            if not isinstance(value, list) or len(value) > 12:
                raise ValueError('Invalid list')
            for item in value:
                if key == 'file_hashes_json':
                    file_hash(item)
                elif key in ('files_changed_json', 'related_files_json'):
                    relative(item)
                else:
                    check_text(item, 180)
        elif key == 'status':
            if value not in STATUSES[kind]:
                raise ValueError('Unknown status')
        elif key in ('priority', 'occurrence_count'):
            if type(value) is not int or not 1 <= value <= (5 if key == 'priority' else 1_000_000):
                raise ValueError('Invalid numeric field')
        elif key == 'requires_approval':
            if type(value) is not bool:
                raise ValueError('Expected boolean')
        elif key.endswith('_at'):
            stamp(value)
        else:
            check_text(value)
    if len(pack(args)) > 3000:
        raise ValueError('Record too large')


def text_schema(limit):
    return {'type': 'string', 'minLength': 1, 'maxLength': limit}


def obj(properties, required=()):
    return {'type': 'object', 'properties': properties, 'required': list(required), 'additionalProperties': False}


ID = {'type': 'integer', 'minimum': 1, 'maximum': 2**53 - 1}
BASE = {'title': text_schema(120), 'summary': text_schema(480),
        'source_type': {'enum': ['code', 'test', 'session', 'git']}, 'source_ref': text_schema(160),
        'git_branch': text_schema(120), 'git_commit': text_schema(64),
        'data': {'type': 'object', 'minProperties': 1, 'maxProperties': 10,
                 'description': 'Strict fields per kind. *_json values are arrays of short strings, not serialized JSON.',
                 'additionalProperties': {'oneOf': [text_schema(600), {'type': 'integer'}, {'type': 'boolean'},
                                                    {'type': 'array', 'maxItems': 12, 'items': text_schema(180)}]}}}
REQUIRED = ['title', 'summary', 'source_type', 'source_ref', 'data']
WRITE = {**BASE, 'kind': {'enum': list(ORDINARY)}}
SCHEMAS = {
    'memory_search': obj({'query': text_schema(128), 'kind': {'enum': list(KINDS)},
                          'limit': {'type': 'integer', 'minimum': 1, 'maximum': 8}}, ['query']),
    'memory_read': obj({'id': ID}, ['id']),
    'memory_get_project_state': obj({}),
    'memory_save': obj(WRITE, REQUIRED + ['kind']),
    'memory_update': obj({**WRITE, 'id': ID, 'expected_version': ID}, REQUIRED + ['kind','id','expected_version']),
    'memory_checkpoint': obj(BASE, REQUIRED),
}
