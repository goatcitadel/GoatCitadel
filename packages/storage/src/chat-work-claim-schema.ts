import type { DatabaseClient } from "./db.js";

// What running chats are searching for or changing. Keys are hashes: no query, folder, answer or credential is stored.
// The PostgreSQL form matches how a new database renders the SQLite table (no CHECK), so new and upgraded installs end
// up with the same shape.
export const CHAT_WORK_CLAIM_POSTGRES_SQL = `
CREATE TABLE IF NOT EXISTS chat_work_claims (
  claim_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES chat_session_meta(session_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  lease_owner_id TEXT,
  kind TEXT NOT NULL,
  work_key TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_work_claims_open_search
  ON chat_work_claims(workspace_id, work_key) WHERE kind = 'search' AND answered_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_work_claims_once_per_turn
  ON chat_work_claims(run_id, kind, work_key) WHERE kind IN ('file', 'topic');
CREATE INDEX IF NOT EXISTS idx_chat_work_claims_same_work ON chat_work_claims(workspace_id, kind, work_key);
CREATE INDEX IF NOT EXISTS idx_chat_work_claims_session ON chat_work_claims(session_id);
`;

export function createChatWorkClaimSchema(db: Pick<DatabaseClient, "exec">): void {
  db.exec(CHAT_WORK_CLAIM_POSTGRES_SQL);
}
