import type { DatabaseClient } from "./db.js";

// Tests of agents. A result keeps the chat's ID without a key to it, because the copied outcome outlives the chat.
// The PostgreSQL form matches how a new database renders the SQLite tables.
export const AGENT_TESTS_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS agent_test_cases (
  case_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  assignment TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_test_cases_workspace ON agent_test_cases(workspace_id, updated_at);
CREATE TABLE IF NOT EXISTS agent_test_runs (
  run_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  case_id TEXT,
  assignment TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  level TEXT NOT NULL,
  names_hidden BIGINT NOT NULL,
  blind BIGINT NOT NULL,
  status TEXT NOT NULL,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  lease_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_test_runs_workspace ON agent_test_runs(workspace_id, created_at);
CREATE TABLE IF NOT EXISTS agent_test_results (
  result_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_test_runs(run_id) ON DELETE CASCADE,
  position BIGINT NOT NULL,
  session_id TEXT,
  candidate_json TEXT NOT NULL,
  agent_json TEXT,
  status TEXT NOT NULL,
  outcome_json TEXT,
  started_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_test_results_session ON agent_test_results(session_id);
CREATE INDEX IF NOT EXISTS idx_agent_test_results_run ON agent_test_results(run_id, position);
CREATE TABLE IF NOT EXISTS agent_test_reviews (
  review_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_test_runs(run_id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  scores_json TEXT NOT NULL,
  judge_json TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_test_reviews_run ON agent_test_reviews(run_id, created_at);
`;

export function createAgentTestSchema(db: Pick<DatabaseClient, "exec">): void {
  db.exec(AGENT_TESTS_POSTGRES_SQL.replaceAll(/\bBIGINT\b/g, "INTEGER"));
}
