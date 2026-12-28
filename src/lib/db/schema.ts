import type { EvalDb } from './adapter';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS datasets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL CHECK (source_type IN ('seed', 'csv', 'jsonl')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS dataset_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  external_row_id TEXT NOT NULL,
  input_text TEXT NOT NULL,
  context_text TEXT NOT NULL,
  model_output TEXT NOT NULL,
  reference_answer TEXT,
  metadata_json TEXT,
  is_gold INTEGER NOT NULL DEFAULT 0 CHECK (is_gold IN (0, 1)),
  gold_answer TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (dataset_id, external_row_id)
);

CREATE TABLE IF NOT EXISTS rubrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  criteria_json TEXT NOT NULL,
  pass_threshold REAL NOT NULL CHECK (pass_threshold >= 0.0 AND pass_threshold <= 1.0),
  confidence_threshold REAL NOT NULL CHECK (confidence_threshold >= 0.0 AND confidence_threshold <= 1.0),
  deterministic_rules_json TEXT NOT NULL,
  auto_reject_high_confidence INTEGER NOT NULL DEFAULT 0 CHECK (auto_reject_high_confidence IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (name, version)
);

CREATE TABLE IF NOT EXISTS eval_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  rubric_id INTEGER NOT NULL REFERENCES rubrics(id) ON DELETE RESTRICT,
  mode TEXT NOT NULL CHECK (mode IN ('demo', 'gemini')),
  model_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  passed_count INTEGER NOT NULL DEFAULT 0 CHECK (passed_count >= 0),
  escalated_count INTEGER NOT NULL DEFAULT 0 CHECK (escalated_count >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS eval_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  row_id INTEGER NOT NULL REFERENCES dataset_rows(id) ON DELETE CASCADE,
  deterministic_passed INTEGER NOT NULL CHECK (deterministic_passed IN (0, 1)),
  deterministic_failures_json TEXT NOT NULL DEFAULT '[]',
  criterion_scores_json TEXT NOT NULL DEFAULT '[]',
  total_score REAL NOT NULL CHECK (total_score >= 0.0 AND total_score <= 1.0),
  confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  judge_rationale TEXT NOT NULL,
  judge_raw_valid INTEGER NOT NULL CHECK (judge_raw_valid IN (0, 1)),
  routing_status TEXT NOT NULL CHECK (
    routing_status IN (
      'auto_approved',
      'auto_rejected',
      'needs_review',
      'human_approved',
      'human_rejected'
    )
  ),
  human_verdict TEXT CHECK (
    human_verdict IS NULL OR human_verdict IN ('approved', 'rejected', 'edited')
  ),
  human_rationale TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (run_id, row_id)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES eval_runs(id) ON DELETE RESTRICT,
  result_id INTEGER REFERENCES eval_results(id) ON DELETE RESTRICT,
  row_id INTEGER REFERENCES dataset_rows(id) ON DELETE RESTRICT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('system', 'judge', 'human')),
  event_type TEXT NOT NULL,
  previous_status TEXT,
  new_status TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_dataset_rows_dataset_id
  ON dataset_rows (dataset_id);

CREATE INDEX IF NOT EXISTS idx_eval_runs_dataset_created
  ON eval_runs (dataset_id, created_at);

CREATE INDEX IF NOT EXISTS idx_eval_results_run_routing
  ON eval_results (run_id, routing_status);

CREATE INDEX IF NOT EXISTS idx_audit_events_run_created
  ON audit_events (run_id, created_at);

CREATE TRIGGER IF NOT EXISTS audit_events_prevent_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_events_prevent_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END;
`;

export async function initializeSchema(db: EvalDb): Promise<void> {
  await db.exec(SCHEMA_SQL);
}
