"""Capabilities are assigned at process launch, never by a tool argument."""

READ = frozenset({'memory_search', 'memory_read', 'memory_get_project_state'})
WRITE = frozenset({'memory_save', 'memory_update', 'memory_checkpoint'})
ORDINARY = ('project_context', 'task_history', 'pending_task', 'error')
PROTECTED = ('decision', 'safety_constraint')
KINDS = (*ORDINARY, *PROTECTED, 'checkpoint')


def authorize(writer, tool):
    if tool not in READ and not (writer and tool in WRITE):
        raise PermissionError('Tool unavailable')


def can_revise(row, kind, expected_version):
    if (kind not in ORDINARY or row['kind'] != kind or row['lifecycle'] != 'active'
            or row['verification_status'] != 'unverified' or row['version'] != expected_version):
        raise PermissionError('Protected record or stale version')
