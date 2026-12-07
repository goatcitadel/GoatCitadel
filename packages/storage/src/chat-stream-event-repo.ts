import type { DatabaseClient, DbStatement } from "./db.js";
import { safeJsonParse } from "./safe-json.js";

export interface ChatStreamEventRecord {
  eventId: string;
  sessionId: string;
  turnId: string;
  sequence: number;
  runId?: string;
  chunkType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface ChatStreamEventRow {
  event_id: string;
  session_id: string;
  turn_id: string;
  sequence: number;
  run_id: string | null;
  chunk_type: string;
  payload_json: string;
  created_at: string;
}

export class ChatStreamEventRepository {
  private readonly insertStmt;
  private readonly upsertStmt;
  private readonly listByTurnStmt;
  private readonly getStmt;
  private readonly getByEventIdStmt;
  private readonly getLatestSequenceStmt;
  private readonly reserveSequenceStmt;
  private readonly advanceSequenceStmt;
  private readonly purgeBeforeStmt;

  public constructor(private readonly db: DatabaseClient) {
    const insertSql = `
      INSERT INTO chat_stream_events (
        event_id, session_id, turn_id, sequence, run_id, chunk_type, payload_json, created_at
      ) VALUES (
        @eventId, @sessionId, @turnId, @sequence, @runId, @chunkType, @payloadJson, @createdAt
      )
    `;
    this.insertStmt = db.prepare(`${insertSql} RETURNING *`);
    this.upsertStmt = db.prepare(`
      ${insertSql}
      ON CONFLICT(event_id) DO UPDATE SET
        session_id = excluded.session_id,
        turn_id = excluded.turn_id,
        sequence = excluded.sequence,
        run_id = excluded.run_id,
        chunk_type = excluded.chunk_type,
        payload_json = excluded.payload_json,
        created_at = excluded.created_at
      RETURNING *
    `);
    this.listByTurnStmt = db.prepare(`
      SELECT *
      FROM chat_stream_events
      WHERE turn_id = @turnId
        AND sequence > @afterSequence
      ORDER BY sequence ASC
      LIMIT @limit
    `);
    this.getStmt = db.prepare(`
      SELECT *
      FROM chat_stream_events
      WHERE turn_id = @turnId
        AND sequence = @sequence
      LIMIT 1
    `);
    this.getByEventIdStmt = db.prepare(`
      SELECT *
      FROM chat_stream_events
      WHERE event_id = ?
      LIMIT 1
    `);
    this.getLatestSequenceStmt = db.prepare(`
      SELECT CAST(last_sequence AS TEXT) AS sequence
      FROM chat_stream_sequence_state WHERE turn_id = ?
    `);
    // The unique turn row serializes reservation, including the first batch.
    this.reserveSequenceStmt = db.prepare(`
      INSERT INTO chat_stream_sequence_state (turn_id, last_sequence) VALUES (@turnId, @count)
      ON CONFLICT (turn_id) DO UPDATE
      SET last_sequence = chat_stream_sequence_state.last_sequence + excluded.last_sequence
      RETURNING CAST(last_sequence AS TEXT) AS sequence
    `);
    this.advanceSequenceStmt = db.prepare(`
      INSERT INTO chat_stream_sequence_state (turn_id, last_sequence) VALUES (@turnId, @sequence)
      ON CONFLICT (turn_id) DO UPDATE SET last_sequence = excluded.last_sequence
      WHERE chat_stream_sequence_state.last_sequence < excluded.last_sequence
    `);
    this.purgeBeforeStmt = db.prepare(`
      DELETE FROM chat_stream_events
      WHERE created_at < ?
    `);
  }

  public append(input: ChatStreamEventRecord): ChatStreamEventRecord {
    return this.db.transaction("immediate", () => {
      this.advanceSequenceStmt.run({ turnId: input.turnId, sequence: input.sequence });
      return this.write(this.upsertStmt, input);
    });
  }

  private write(statement: DbStatement, input: ChatStreamEventRecord): ChatStreamEventRecord {
    const row = toChatStreamEventRow(
      statement.get({
        eventId: input.eventId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        sequence: input.sequence,
        runId: input.runId ?? null,
        chunkType: input.chunkType,
        payloadJson: JSON.stringify(input.payload),
        createdAt: input.createdAt,
      }),
    );
    if (!row) {
      throw new Error("Stored Chat stream event did not return a valid row.");
    }
    return mapRow(row);
  }

  public appendNext(input: Omit<ChatStreamEventRecord, "sequence">): ChatStreamEventRecord {
    return this.appendNextBatch([input])[0]!;
  }

  public appendNextBatch(inputs: readonly Omit<ChatStreamEventRecord, "sequence">[]): ChatStreamEventRecord[] {
    const first = inputs[0];
    if (!first) {
      return [];
    }
    const { turnId } = first;
    if (inputs.some((input) => input.turnId !== turnId)) {
      throw new Error("Chat stream event batches must target one turn.");
    }
    if (new Set(inputs.map((input) => input.eventId)).size !== inputs.length) {
      throw new Error("Chat stream event batches cannot repeat an event ID.");
    }
    return this.db.transaction("immediate", () => {
      const reserved = this.reserveSequenceStmt.get<{ sequence: string }>({ turnId, count: inputs.length });
      const latest = Number(reserved?.sequence);
      if (!Number.isSafeInteger(latest) || latest < inputs.length) {
        throw new Error("Could not reserve a valid Chat stream sequence.");
      }
      const previous = latest - inputs.length;
      return inputs.map((input, index) => {
        const sequence = previous + index + 1;
        // Insertion conflicts roll back the batch and leave retained cursors intact.
        return this.write(this.insertStmt, { ...input, sequence, payload: { ...input.payload, sequence } });
      });
    });
  }

  public listByTurn(turnId: string, afterSequence = 0, limit = 500): ChatStreamEventRecord[] {
    const rows = toChatStreamEventRows(
      this.listByTurnStmt.all({
        turnId,
        afterSequence,
        limit: Math.max(1, Math.min(limit, 5_000)),
      }),
    );
    return rows.map(mapRow);
  }

  public get(turnId: string, sequence: number): ChatStreamEventRecord | undefined {
    const row = toChatStreamEventRow(
      this.getStmt.get({
        turnId,
        sequence,
      }),
    );
    return row ? mapRow(row) : undefined;
  }

  public getByEventId(eventId: string): ChatStreamEventRecord | undefined {
    const row = toChatStreamEventRow(this.getByEventIdStmt.get(eventId));
    return row ? mapRow(row) : undefined;
  }

  public getLatestSequence(turnId: string): number {
    const row = this.getLatestSequenceStmt.get<{ sequence: string }>(turnId);
    return Number(row?.sequence ?? 0);
  }

  public purgeBefore(createdAtExclusive: string): number {
    return Number(this.purgeBeforeStmt.run(createdAtExclusive).changes ?? 0);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChatStreamEventRow(value: unknown): value is ChatStreamEventRow {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.event_id === "string" &&
    typeof value.session_id === "string" &&
    typeof value.turn_id === "string" &&
    typeof value.sequence === "number" &&
    (typeof value.run_id === "string" || value.run_id === null) &&
    typeof value.chunk_type === "string" &&
    typeof value.payload_json === "string" &&
    typeof value.created_at === "string"
  );
}

function toChatStreamEventRow(value: unknown): ChatStreamEventRow | undefined {
  return isChatStreamEventRow(value) ? value : undefined;
}

function toChatStreamEventRows(value: unknown): ChatStreamEventRow[] {
  return Array.isArray(value) ? value.filter(isChatStreamEventRow) : [];
}

function mapRow(row: ChatStreamEventRow): ChatStreamEventRecord {
  return {
    eventId: row.event_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    sequence: row.sequence,
    runId: row.run_id ?? undefined,
    chunkType: row.chunk_type,
    payload: parsePayload(row.payload_json),
    createdAt: row.created_at,
  };
}

function parsePayload(raw: string): Record<string, unknown> {
  const parsed = safeJsonParse<unknown>(raw, {});
  return isRecord(parsed) ? parsed : {};
}
