import type { DatabaseClient } from "./db.js";

// Share the frozen creation SQL between SQLite and the PostgreSQL migration.
export const TRIGGER_STORAGE_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS trigger_records (
  trigger_id TEXT NOT NULL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  enabled BIGINT NOT NULL,
  secret_ref TEXT,
  job_id TEXT NOT NULL,
  max_per_minute BIGINT NOT NULL,
  daily_run_cap BIGINT NOT NULL,
  include_fields_json TEXT,
  revision BIGINT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CONSTRAINT trigger_records_kind_check CHECK (kind IN ('webhook', 'gmail')),
  CONSTRAINT trigger_records_enabled_check CHECK (enabled IN (0, 1)),
  CONSTRAINT trigger_records_revision_check CHECK (revision > 0),
  CONSTRAINT trigger_records_caps_check CHECK (max_per_minute > 0 AND daily_run_cap > 0)
);
CREATE TABLE IF NOT EXISTS trigger_deliveries (
  delivery_id TEXT NOT NULL PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  evidence_artifact_id TEXT,
  CONSTRAINT trigger_deliveries_trigger_id_fkey FOREIGN KEY (trigger_id) REFERENCES trigger_records(trigger_id),
  CONSTRAINT trigger_deliveries_outcome_check CHECK (outcome IN ('accepted', 'rejected'))
);
CREATE INDEX IF NOT EXISTS idx_trigger_records_workspace ON trigger_records(workspace_id, trigger_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trigger_deliveries_trigger_event ON trigger_deliveries(trigger_id, event_id);
CREATE INDEX IF NOT EXISTS idx_trigger_deliveries_recent ON trigger_deliveries(trigger_id, received_at DESC, delivery_id DESC);
`;

export function createTriggerSchema(db: Pick<DatabaseClient, "exec">): void {
  db.exec(TRIGGER_STORAGE_POSTGRES_SQL.replaceAll(/\bBIGINT\b/g, "INTEGER"));
}

// The v2 renderer omits checks and owns its delivery unique index through a
// constraint. Normalize both forms in one transaction and fail on invalid rows.
export const TRIGGER_STORAGE_CONVERGENCE_POSTGRES_SQL = `

ALTER TABLE trigger_records DROP CONSTRAINT IF EXISTS trigger_records_kind_check;
ALTER TABLE trigger_records ADD CONSTRAINT trigger_records_kind_check CHECK (kind IN ('webhook', 'gmail'));

ALTER TABLE trigger_records DROP CONSTRAINT IF EXISTS trigger_records_enabled_check;
ALTER TABLE trigger_records ADD CONSTRAINT trigger_records_enabled_check CHECK (enabled IN (0, 1));

ALTER TABLE trigger_records DROP CONSTRAINT IF EXISTS trigger_records_revision_check;
ALTER TABLE trigger_records ADD CONSTRAINT trigger_records_revision_check CHECK (revision > 0);

ALTER TABLE trigger_records DROP CONSTRAINT IF EXISTS trigger_records_caps_check;
ALTER TABLE trigger_records ADD CONSTRAINT trigger_records_caps_check CHECK (max_per_minute > 0 AND daily_run_cap > 0);
ALTER TABLE trigger_deliveries DROP CONSTRAINT IF EXISTS trigger_deliveries_trigger_id_fkey;
ALTER TABLE trigger_deliveries ADD CONSTRAINT trigger_deliveries_trigger_id_fkey FOREIGN KEY (trigger_id) REFERENCES trigger_records(trigger_id);
ALTER TABLE trigger_deliveries DROP CONSTRAINT IF EXISTS idx_trigger_deliveries_trigger_event;
ALTER TABLE trigger_deliveries DROP CONSTRAINT IF EXISTS trigger_deliveries_outcome_check;
ALTER TABLE trigger_deliveries ADD CONSTRAINT trigger_deliveries_outcome_check CHECK (outcome IN ('accepted', 'rejected'));
DROP INDEX IF EXISTS idx_trigger_records_workspace;
DROP INDEX IF EXISTS idx_trigger_deliveries_trigger_event;
DROP INDEX IF EXISTS idx_trigger_deliveries_recent;
CREATE INDEX idx_trigger_records_workspace ON trigger_records(workspace_id, trigger_id);
CREATE UNIQUE INDEX idx_trigger_deliveries_trigger_event ON trigger_deliveries(trigger_id, event_id);
CREATE INDEX idx_trigger_deliveries_recent ON trigger_deliveries(trigger_id, received_at DESC, delivery_id DESC);
`;
