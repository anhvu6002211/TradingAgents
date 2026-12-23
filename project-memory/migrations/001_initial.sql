-- One fixed project per file. The application opens this migration in BEGIN IMMEDIATE.
CREATE TABLE memory_records (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT 'tradingagents' CHECK(project_id='tradingagents'),
    kind TEXT NOT NULL CHECK(kind IN ('project_context','decision','task_history','pending_task','error','safety_constraint','checkpoint')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK(source_type IN ('code','test','session','git','operator')),
    source_ref TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    verified_at TEXT,
    expires_at TEXT,
    version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
    verification_status TEXT NOT NULL DEFAULT 'unverified'
      CHECK(verification_status IN ('unverified','verified','user_approved','rejected')),
    lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','superseded','archived')),
    supersedes_id INTEGER UNIQUE REFERENCES memory_records(id),
    git_branch TEXT,
    git_commit TEXT,
    content_hash TEXT NOT NULL,
    UNIQUE(id,kind),
    CHECK((version=1) = (supersedes_id IS NULL)),
    CHECK(verification_status NOT IN ('verified','user_approved') OR verified_at IS NOT NULL),
    CHECK(kind!='safety_constraint' OR verification_status='user_approved')
) STRICT;
CREATE UNIQUE INDEX unique_active_hash ON memory_records(content_hash) WHERE lifecycle='active';
CREATE INDEX state_lookup ON memory_records(kind,lifecycle,verification_status,id DESC);
CREATE TRIGGER revision_chain BEFORE INSERT ON memory_records
WHEN NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM memory_records WHERE id=NEW.supersedes_id AND kind=NEW.kind
      AND lifecycle='superseded' AND version=NEW.version-1
) BEGIN SELECT RAISE(ABORT,'invalid revision'); END;

CREATE TABLE project_context (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('project_context') STORED,
    topic TEXT NOT NULL, architecture TEXT, technology_stack TEXT, directory_structure TEXT,
    current_state TEXT NOT NULL, evidence_json TEXT CHECK(json_valid(evidence_json)),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE TABLE decisions (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('decision') STORED,
    decision_key TEXT NOT NULL, decision_text TEXT NOT NULL, rationale TEXT NOT NULL,
    decided_at TEXT, approved_by TEXT, approval_ref TEXT,
    status TEXT NOT NULL CHECK(status IN ('proposed','approved','superseded','rejected')),
    CHECK(status!='approved' OR (approved_by IS NOT NULL AND approval_ref IS NOT NULL AND decided_at IS NOT NULL)),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE UNIQUE INDEX active_decision ON decisions(decision_key) WHERE status='approved';
CREATE TABLE task_history (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('task_history') STORED,
    task_name TEXT NOT NULL, description TEXT, files_changed_json TEXT NOT NULL CHECK(json_valid(files_changed_json)),
    test_results_json TEXT CHECK(json_valid(test_results_json)), model_used TEXT, started_at TEXT, completed_at TEXT,
    status TEXT NOT NULL CHECK(status IN ('completed','partial','failed','cancelled')),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE TABLE pending_tasks (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('pending_task') STORED,
    task_name TEXT NOT NULL, priority INTEGER NOT NULL CHECK(priority BETWEEN 1 AND 5),
    next_action TEXT NOT NULL, blockers TEXT, related_files_json TEXT CHECK(json_valid(related_files_json)),
    requires_approval INTEGER NOT NULL DEFAULT 0 CHECK(requires_approval IN (0,1)),
    status TEXT NOT NULL CHECK(status IN ('pending','in_progress','blocked','completed','cancelled')),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE INDEX pending_priority ON pending_tasks(status,priority);
CREATE TABLE error_history (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('error') STORED,
    error_fingerprint TEXT NOT NULL, error_message TEXT NOT NULL, verified_root_cause TEXT, successful_fix TEXT,
    failed_attempts_json TEXT CHECK(json_valid(failed_attempts_json)), related_files_json TEXT CHECK(json_valid(related_files_json)),
    occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK(occurrence_count>0), last_seen_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open','investigating','resolved','recurring')),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE INDEX error_key ON error_history(error_fingerprint);
CREATE TABLE safety_constraints (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('safety_constraint') STORED,
    constraint_key TEXT NOT NULL, constraint_value_json TEXT NOT NULL CHECK(json_valid(constraint_value_json)),
    enforcement_layer TEXT NOT NULL, severity TEXT NOT NULL CHECK(severity IN ('critical','high','normal')),
    approval_ref TEXT NOT NULL, approved_at TEXT NOT NULL,
    requires_user_approval INTEGER NOT NULL DEFAULT 1 CHECK(requires_user_approval=1),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE TABLE checkpoints (
    record_id INTEGER PRIMARY KEY, kind TEXT GENERATED ALWAYS AS ('checkpoint') STORED,
    session_id TEXT NOT NULL, completed_json TEXT NOT NULL CHECK(json_valid(completed_json)),
    pending_json TEXT NOT NULL CHECK(json_valid(pending_json)), environment_summary_json TEXT CHECK(json_valid(environment_summary_json)),
    file_hashes_json TEXT CHECK(json_valid(file_hashes_json)), next_steps TEXT NOT NULL,
    runtime_verified INTEGER NOT NULL DEFAULT 0 CHECK(runtime_verified IN (0,1)),
    FOREIGN KEY(record_id,kind) REFERENCES memory_records(id,kind)
) STRICT;
CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY, record_id INTEGER NOT NULL REFERENCES memory_records(id), action TEXT NOT NULL,
    actor TEXT NOT NULL, previous_version INTEGER, new_version INTEGER NOT NULL, approval_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER audit_no_edit BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE VIRTUAL TABLE memory_fts USING fts5(title,summary,search_text, tokenize='unicode61 remove_diacritics 2');
PRAGMA application_id=1414548785;
PRAGMA user_version=1;
