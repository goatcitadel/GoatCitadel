import type { DatabaseSync } from "node:sqlite";

export const CHAT_STREAM_SEQUENCE_STATE_SQL = `
CREATE TABLE IF NOT EXISTS chat_stream_sequence_state (
  turn_id TEXT PRIMARY KEY NOT NULL,
  last_sequence BIGINT NOT NULL CHECK (last_sequence >= 0)
);
`;

export const CHAT_STREAM_SEQUENCE_BACKFILL_SQL = `
INSERT INTO chat_stream_sequence_state (turn_id, last_sequence)
SELECT turn_id, MAX(sequence) FROM chat_stream_events GROUP BY turn_id
ON CONFLICT (turn_id) DO NOTHING;
`;

export function createChatStreamSequenceState(db: DatabaseSync): void {
  db.exec(CHAT_STREAM_SEQUENCE_STATE_SQL);
}

export function backfillChatStreamSequenceState(db: DatabaseSync): void {
  db.exec(CHAT_STREAM_SEQUENCE_BACKFILL_SQL);
}

export const CHAT_STREAM_SEQUENCE_RECONCILE_SQL = `
INSERT INTO chat_stream_sequence_state (turn_id, last_sequence)
SELECT turn_id, MAX(sequence) FROM chat_stream_events GROUP BY turn_id
ON CONFLICT (turn_id) DO UPDATE
SET last_sequence = excluded.last_sequence
WHERE chat_stream_sequence_state.last_sequence < excluded.last_sequence;
`;

export function reconcileChatStreamSequenceState(db: DatabaseSync): void {
  db.exec(CHAT_STREAM_SEQUENCE_RECONCILE_SQL);
}
