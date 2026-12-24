import type { DatabaseClient } from "./db.js";

// One row per chat, so a chat can never have two goals working at once. The PostgreSQL form matches how a new
// database renders the SQLite table (BIGINT, no CHECK), so new and upgraded installs end up with the same shape.
export const CHAT_GOAL_RUN_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS chat_goal_runs (
  session_id TEXT PRIMARY KEY REFERENCES chat_session_meta(session_id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  check_command TEXT,
  check_folder TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  detail TEXT,
  steps_per_run BIGINT NOT NULL,
  budget_per_run_micros BIGINT NOT NULL,
  steps_used BIGINT NOT NULL,
  step_limit BIGINT NOT NULL,
  cost_micros BIGINT NOT NULL,
  cost_limit_micros BIGINT NOT NULL,
  last_check_json TEXT,
  failure_key TEXT,
  same_failure_count BIGINT NOT NULL,
  step_turn_id TEXT,
  last_turn_id TEXT,
  actor_id TEXT NOT NULL,
  actor_source TEXT,
  revision BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_goal_runs_status ON chat_goal_runs(status, updated_at);
`;

export function createChatGoalRunSchema(db: Pick<DatabaseClient, "exec">): void {
  db.exec(CHAT_GOAL_RUN_POSTGRES_SQL.replaceAll(/\bBIGINT\b/g, "INTEGER"));
}
