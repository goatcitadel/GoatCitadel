import type { DatabaseSync } from "node:sqlite";

/**
 * One row per group of background helpers: its presence is what makes a fan-out a background one, and `delivered_at`
 * records that the chat has its result. The partial index allows one unfinished group per chat.
 */
const CHAT_BACKGROUND_HELPER_SQL = `
  CREATE TABLE IF NOT EXISTS chat_background_helpers (
    invocation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_background_helpers_open
    ON chat_background_helpers(session_id) WHERE delivered_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_chat_background_helpers_session
    ON chat_background_helpers(session_id, created_at);
`;

export const CHAT_BACKGROUND_HELPER_POSTGRES_SQL = CHAT_BACKGROUND_HELPER_SQL;

export function createChatBackgroundHelperSchema(db: DatabaseSync): void {
  db.exec(CHAT_BACKGROUND_HELPER_SQL);
}
