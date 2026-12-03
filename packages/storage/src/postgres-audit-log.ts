import { randomUUID } from "node:crypto";
import type { DatabaseClient } from "./db.js";
import { sanitizeForAudit, type AuditAppendOptions, type AuditStream } from "./audit-log.js";
import { getRequestAttribution } from "./request-attribution.js";

interface AuditPayloadRow {
  payload?: unknown;
}

interface RecentAuditRow extends AuditPayloadRow {
  event_sequence: string | number | bigint;
}

const AUDIT_RECENT_PAGE_SIZE = 256;

export class PostgresAuditLog {
  private readonly sequenceLockStmt;
  private readonly nextSequenceStmt;
  private readonly insertStmt;
  private readonly listStmt;
  private readonly newestPageStmt;
  private readonly previousPageStmt;

  public constructor(private readonly db: DatabaseClient) {
    this.sequenceLockStmt = db.prepare(`
      SELECT pg_advisory_xact_lock(hashtextextended('goatcitadel:audit-sequence:' || @streamName, 0))
    `);
    this.nextSequenceStmt = db.prepare(`
      SELECT (COALESCE(MAX(event_sequence), 0) + 1)::text AS next_sequence
      FROM audit_events
      WHERE stream_name = ?
    `);
    this.insertStmt = db.prepare(`
      INSERT INTO audit_events (
        stream_name,
        event_id,
        event_sequence,
        legacy_offset,
        occurred_at,
        actor_id,
        payload
      ) VALUES (
        @streamName,
        @eventId,
        @eventSequence,
        NULL,
        @occurredAt,
        @actorId,
        @payload
      )
      ON CONFLICT (stream_name, event_id) DO NOTHING
    `);
    this.listStmt = db.prepare(`
      SELECT payload::text
      FROM audit_events
      WHERE stream_name = ?
      ORDER BY event_sequence ASC, occurred_at ASC
    `);
    this.newestPageStmt = db.prepare(`
      SELECT event_sequence::text, payload::text FROM audit_events
      WHERE stream_name = @streamName
      ORDER BY audit_events.event_sequence DESC LIMIT @limit
    `);
    this.previousPageStmt = db.prepare(`
      SELECT event_sequence::text, payload::text FROM audit_events
      WHERE stream_name = @streamName AND event_sequence < @beforeSequence
      ORDER BY audit_events.event_sequence DESC LIMIT @limit
    `);
  }

  public async append(
    stream: AuditStream,
    payload: Record<string, unknown>,
    options?: AuditAppendOptions,
  ): Promise<void> {
    const attribution = options?.attribution ?? getRequestAttribution();
    const baseRecord = {
      ...payload,
      timestamp:
        options?.occurredAt ?? (typeof payload.timestamp === "string" ? payload.timestamp : new Date().toISOString()),
      correlationId: payload.correlationId ?? attribution?.correlationId,
      traceId: payload.traceId ?? attribution?.traceId,
      originSurface: payload.originSurface ?? attribution?.originSurface,
      actorId: payload.actorId ?? attribution?.actorId,
      deviceId: payload.deviceId ?? attribution?.deviceId,
      grantId: payload.grantId ?? attribution?.grantId,
      companionSessionId: payload.companionSessionId ?? attribution?.companionSessionId,
      ...(options?.deliveryId ? { eventId: options.deliveryId, deliveryId: options.deliveryId } : {}),
    };
    const sanitizedRecord = sanitizeForAudit(baseRecord);
    const eventId = assertPostgresAuditText(options?.deliveryId ?? String(payload.eventId ?? randomUUID()), "event ID");
    const occurredAt = assertPostgresAuditText(baseRecord.timestamp, "timestamp");
    const actorId = typeof baseRecord.actorId === "string" ? assertPostgresAuditText(baseRecord.actorId, "actor ID") : null;
    this.db.transaction("immediate", () => {
      // PostgreSQL BEGIN does not serialize MAX+1 allocation, including an empty stream.
      this.sequenceLockStmt.get({ streamName: stream });
      const nextSequenceRow = this.nextSequenceStmt.get(stream) as { next_sequence?: string | bigint | number } | undefined;
      const nextSequence = nextSequenceRow?.next_sequence ?? 1;
      const payloadJson = JSON.stringify(sanitizeJsonValueForJsonb(sanitizedRecord));
      this.insertStmt.run({
        streamName: stream,
        eventId,
        eventSequence: nextSequence,
        occurredAt,
        actorId,
        payload: payloadJson,
      });
    });
  }

  public async list(stream: AuditStream): Promise<Record<string, unknown>[]> {
    return (this.listStmt.all(stream) as AuditPayloadRow[]).flatMap(parseAuditPayload);
  }

  public async pruneOlderThan(cutoff: string, options: { dryRun: boolean }): Promise<number> {
    if (options.dryRun) {
      const row = this.db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE occurred_at < ?")
        .get<{ count: string | number }>(cutoff);
      return Number(row?.count ?? 0);
    }
    return this.db.prepare("DELETE FROM audit_events WHERE occurred_at < ?").run(cutoff).changes;
  }

  /** Newest `limit` matching records in stream order (parity with AuditLog.listRecent). */
  public async listRecent(
    stream: AuditStream,
    limit: number,
    predicate: (record: Record<string, unknown>) => boolean = () => true,
  ): Promise<Record<string, unknown>[]> {
    if (!Number.isFinite(limit) || limit < 1) return [];
    const count = Math.floor(limit);
    const matches: Record<string, unknown>[] = [];
    let beforeSequence: RecentAuditRow["event_sequence"] | undefined;
    while (matches.length < count) {
      const rows = (
        beforeSequence === undefined
          ? this.newestPageStmt.all({ streamName: stream, limit: AUDIT_RECENT_PAGE_SIZE })
          : this.previousPageStmt.all({ streamName: stream, beforeSequence, limit: AUDIT_RECENT_PAGE_SIZE })
      ) as RecentAuditRow[];
      for (const row of rows) {
        const [record] = parseAuditPayload(row);
        if (record && predicate(record)) matches.push(record);
        if (matches.length === count) break;
      }
      if (rows.length < AUDIT_RECENT_PAGE_SIZE || matches.length === count) break;
      // Preserve PostgreSQL's bigint cursor without converting it through an imprecise JS number.
      beforeSequence = rows[rows.length - 1]!.event_sequence;
    }
    return matches.reverse();
  }
}

function parseAuditPayload(row: AuditPayloadRow): Record<string, unknown>[] {
  try {
    const parsed: unknown = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? [parsed as Record<string, unknown>] : [];
  } catch {
    return [];
  }
}

function assertPostgresAuditText(value: string, field: string): string {
  if (sanitizeJsonbString(value) !== value) {
    throw new Error(`Audit ${field} contains characters PostgreSQL cannot store.`);
  }
  return value;
}

function sanitizeJsonValueForJsonb(value: unknown): unknown {
  if (typeof value === "string") {
    return sanitizeJsonbString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValueForJsonb(item));
  }
  if (value && typeof value === "object") {
    const entries = new Map<string, unknown>();
    for (const [key, entry] of Object.entries(value)) {
      const sanitizedKey = sanitizeJsonbString(key);
      if (entries.has(sanitizedKey)) throw new Error("Audit payload contains keys that would collide in PostgreSQL.");
      entries.set(sanitizedKey, sanitizeJsonValueForJsonb(entry));
    }
    return Object.fromEntries(entries);
  }
  return value;
}

function sanitizeJsonbString(value: string): string {
  let sanitized = "";
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index);
    if (codePoint === 0x0000) {
      continue;
    }
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const nextCodePoint = value.charCodeAt(index + 1);
      if (nextCodePoint >= 0xdc00 && nextCodePoint <= 0xdfff) {
        sanitized += value.charAt(index) + value.charAt(index + 1);
        index += 1;
      }
      continue;
    }
    if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      continue;
    }
    sanitized += value.charAt(index);
  }
  return sanitized;
}
