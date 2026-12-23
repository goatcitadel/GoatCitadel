import { randomUUID } from "node:crypto";
import type { DatabaseClient } from "./db.js";
import type { RealtimeEvent } from "@goatcitadel/contracts";
import { safeJsonParse } from "./safe-json.js";
import { getRequestAttribution, type RequestAttribution } from "./request-attribution.js";

const REALTIME_EVENT_CLASS_KEY = "__gcEventClass";
const REALTIME_EVENT_AUTHORITY_KEY = "__gcEventAuthority";
const REALTIME_EVENT_LINKS_KEY = "__gcEventLinks";

interface RealtimeEventRow {
  event_id: string;
  sequence: number;
  event_type: string;
  source: string;
  payload_json: string;
  created_at: string;
}

export class RealtimeEventRepository {
  private readonly insertStmt;
  private readonly getByIdStmt;
  private readonly allocateSequenceStmt;
  private readonly listLatestStmt;
  private readonly listBySequenceStmt;
  private readonly listAfterSequenceStmt;
  private readonly boundsStmt;
  private readonly listStmt;
  private readonly countStmt;
  private readonly lockSequenceStmt;
  private readonly overflowBoundaryStmt;
  private readonly ageBoundaryStmt;
  private readonly pruneThroughStmt;
  private readonly recordRetentionFloorStmt;
  private appendCount = 0;

  public constructor(private readonly db: DatabaseClient) {
    const optionalCursorCreatedAt = db.dialect === "postgres" ? "CAST(@cursorCreatedAt AS TEXT)" : "@cursorCreatedAt";
    // Match only the persisted event link, just like Work History. Keep global reads
    // (including SSE replay) unchanged and skip JSON extraction on that path.
    const workspaceLink =
      db.dialect === "postgres"
        ? `CAST(payload_json AS jsonb) -> '${REALTIME_EVENT_LINKS_KEY}' ->> 'workspaceId'`
        : `json_extract(payload_json, '$.${REALTIME_EVENT_LINKS_KEY}.workspaceId')`;
    const inWorkspace = `(CAST(@workspaceId AS TEXT) IS NULL OR ${workspaceLink} = @workspaceId)`;
    this.allocateSequenceStmt = db.prepare(`
      UPDATE realtime_event_sequence_state
      SET last_sequence = last_sequence + 1
      WHERE stream_name = 'events'
      RETURNING last_sequence
    `);
    this.insertStmt = db.prepare(`
      INSERT INTO realtime_events (
        event_id, sequence, event_type, source, payload_json, created_at
      ) VALUES (
        @eventId, @sequence, @eventType, @source, @payloadJson, @createdAt
      )
      ON CONFLICT(event_id) DO NOTHING
    `);
    this.getByIdStmt = db.prepare(`
      SELECT *
      FROM realtime_events
      WHERE event_id = ?
      LIMIT 1
    `);

    this.listLatestStmt = db.prepare(`
      SELECT * FROM realtime_events
      WHERE ${inWorkspace}
      ORDER BY sequence DESC
      LIMIT @limit
    `);

    this.listBySequenceStmt = db.prepare(`
      SELECT * FROM realtime_events
      WHERE sequence < @cursorSequence AND ${inWorkspace}
      ORDER BY sequence DESC
      LIMIT @limit
    `);

    this.listAfterSequenceStmt = db.prepare(`
      SELECT * FROM realtime_events
      WHERE sequence > @afterSequence
      ORDER BY sequence ASC
      LIMIT @limit
    `);

    this.boundsStmt = db.prepare(`
      SELECT
        MIN(sequence) AS oldest_sequence,
        MAX(sequence) AS newest_sequence,
        (SELECT last_sequence FROM realtime_event_sequence_state
          WHERE stream_name = 'events:retention-floor') AS last_pruned_sequence,
        (SELECT last_sequence FROM realtime_event_sequence_state
          WHERE stream_name = 'events') AS last_allocated_sequence
      FROM realtime_events
    `);

    this.listStmt = db.prepare(`
      SELECT * FROM realtime_events
      WHERE ${inWorkspace} AND (
        ${optionalCursorCreatedAt} IS NULL
        OR created_at < @cursorCreatedAt
        OR (created_at = @cursorCreatedAt AND event_id < @cursorEventId)
      )
      ORDER BY created_at DESC, event_id DESC
      LIMIT @limit
    `);

    this.countStmt = db.prepare(`
      SELECT COUNT(*) AS count
      FROM realtime_events
    `);
    this.lockSequenceStmt = db.prepare(`
      UPDATE realtime_event_sequence_state SET last_sequence = last_sequence
      WHERE stream_name = 'events'
    `);
    this.overflowBoundaryStmt = db.prepare(`
      SELECT MAX(sequence) AS through_sequence FROM (
        SELECT sequence
        FROM realtime_events
        ORDER BY sequence ASC
        LIMIT @overflowRows
      ) AS prefix
    `);
    this.ageBoundaryStmt = db.prepare(`
      SELECT MAX(sequence) AS through_sequence FROM realtime_events WHERE created_at < @cutoff
    `);
    this.pruneThroughStmt = db.prepare(`
      DELETE FROM realtime_events WHERE sequence <= @throughSequence
    `);
    this.recordRetentionFloorStmt = db.prepare(`
      INSERT INTO realtime_event_sequence_state (stream_name, last_sequence)
      VALUES ('events:retention-floor', @throughSequence)
      ON CONFLICT(stream_name) DO UPDATE SET last_sequence = CASE
        WHEN realtime_event_sequence_state.last_sequence < excluded.last_sequence THEN excluded.last_sequence
        ELSE realtime_event_sequence_state.last_sequence END
    `);
  }

  public append(
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId">,
    createdAt = new Date().toISOString(),
  ): RealtimeEvent {
    return this.appendInternal(eventType, source, payload, options, createdAt, randomUUID(), undefined).event;
  }

  public appendIdempotent(
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    options: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId"> | undefined,
    input: { deliveryId: string; occurredAt: string; attribution?: RequestAttribution },
  ): { event: RealtimeEvent; inserted: boolean } {
    return this.appendInternal(
      eventType,
      source,
      { ...payload, deliveryId: input.deliveryId },
      options,
      input.occurredAt,
      input.deliveryId,
      input.attribution ?? {},
    );
  }

  private appendInternal(
    eventType: string,
    source: string,
    payload: Record<string, unknown>,
    options: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId"> | undefined,
    createdAt: string,
    eventId: string,
    capturedAttribution: RequestAttribution | undefined,
  ): { event: RealtimeEvent; inserted: boolean } {
    const normalizedOptions = normalizeRealtimeEventOptions(eventType, source, payload, options);
    const attribution = capturedAttribution ?? getRequestAttribution();
    const attributedPayload = {
      ...embedRealtimeEnvelope(payload, normalizedOptions),
      correlationId: options?.correlationId ?? payload.correlationId ?? attribution?.correlationId,
      traceId: payload.traceId ?? attribution?.traceId,
      originSurface: payload.originSurface ?? attribution?.originSurface,
      actorId: payload.actorId ?? attribution?.actorId,
      deviceId: payload.deviceId ?? attribution?.deviceId,
      grantId: payload.grantId ?? attribution?.grantId,
      companionSessionId: payload.companionSessionId ?? attribution?.companionSessionId,
    };
    const write = this.db.transaction("immediate", () => {
      const existing = this.getByIdStmt.get(eventId) as RealtimeEventRow | undefined;
      if (existing) {
        return { row: existing, inserted: false };
      }
      const nextSequenceRow = toSequenceStateRow(this.allocateSequenceStmt.get());
      const allocatedSequence = Number(nextSequenceRow?.last_sequence ?? 1);
      const insert = this.insertStmt.run({
        eventId,
        sequence: allocatedSequence,
        eventType,
        source,
        payloadJson: JSON.stringify(attributedPayload),
        createdAt,
      });
      const row = this.getByIdStmt.get(eventId) as RealtimeEventRow | undefined;
      if (!row) {
        throw new Error(`Realtime event ${eventId} was not persisted.`);
      }
      return { row, inserted: Number(insert.changes ?? 0) > 0 };
    });
    const event = mapRealtimeEventRow(write.row);
    if (!write.inserted) {
      assertRealtimeIdempotencyMatch(event, { eventType, source, payload: stripRealtimeEnvelope(attributedPayload) });
    }
    if (write.inserted) {
      this.appendCount += 1;
    }
    if (write.inserted && this.appendCount % 100 === 0) {
      this.pruneToMaxRows(10000);
    }
    return { event, inserted: write.inserted };
  }

  public list(limit: number, cursor?: string, workspaceId?: string): RealtimeEvent[] {
    const sequenceCursor = parseSequenceCursor(cursor);
    if (sequenceCursor !== undefined) {
      const rows = this.listBySequenceStmt.all({
        limit,
        cursorSequence: sequenceCursor,
        workspaceId: workspaceId ?? null,
      });
      return toRealtimeEventRows(rows).map(mapRealtimeEventRow);
    }

    const parsedCursor = parseCompositeCursor(cursor);
    const rows = parsedCursor
      ? this.listStmt.all({
          limit,
          cursorCreatedAt: parsedCursor.timestamp,
          workspaceId: workspaceId ?? null,
          cursorEventId: parsedCursor.key,
        })
      : this.listLatestStmt.all({ limit, workspaceId: workspaceId ?? null });

    return toRealtimeEventRows(rows).map(mapRealtimeEventRow);
  }

  public listAfterSequence(afterSequence: number, limit: number): RealtimeEvent[] {
    const rows = toRealtimeEventRows(
      this.listAfterSequenceStmt.all({
        afterSequence,
        limit,
      }),
    );
    return rows.map(mapRealtimeEventRow);
  }

  /**
   * `lastAllocatedSequence` is the highest sequence this store ever handed out. Pruning never lowers it, so a
   * cursor above it came from another store, such as this one before a restore.
   */
  public getSequenceBounds(): {
    oldestSequence?: number;
    newestSequence?: number;
    lastPrunedSequence?: number;
    lastAllocatedSequence?: number;
  } {
    const row = this.boundsStmt.get() as
      | {
          oldest_sequence?: number | null;
          newest_sequence?: number | null;
          last_pruned_sequence?: number | null;
          last_allocated_sequence?: number | null;
        }
      | undefined;
    return {
      oldestSequence: typeof row?.oldest_sequence === "number" ? row.oldest_sequence : undefined,
      newestSequence: typeof row?.newest_sequence === "number" ? row.newest_sequence : undefined,
      ...(typeof row?.last_pruned_sequence === "number" && row.last_pruned_sequence > 0
        ? { lastPrunedSequence: row.last_pruned_sequence }
        : {}),
      ...(typeof row?.last_allocated_sequence === "number"
        ? { lastAllocatedSequence: row.last_allocated_sequence }
        : {}),
    };
  }

  public pruneOlderThan(cutoffIso: string): number {
    return this.db.transaction("immediate", () => {
      this.lockRetention();
      const boundary = this.ageBoundaryStmt.get({ cutoff: cutoffIso }) as
        | { through_sequence?: number | null }
        | undefined;
      return this.pruneThrough(boundary?.through_sequence);
    });
  }

  public pruneToMaxRows(maxRows: number): number {
    const normalizedMaxRows = Math.max(1, Math.floor(maxRows));
    return this.db.transaction("immediate", () => {
      this.lockRetention();
      const countRow = toCountRow(this.countStmt.get());
      const totalRows = Number(countRow?.count ?? 0);
      if (totalRows <= normalizedMaxRows) {
        return 0;
      }
      const overflowRows = totalRows - normalizedMaxRows;
      const boundary = this.overflowBoundaryStmt.get({ overflowRows }) as
        | { through_sequence?: number | null }
        | undefined;
      return this.pruneThrough(boundary?.through_sequence);
    });
  }

  private lockRetention(): void {
    // Appends take this same canonical row lock before allocating/inserting.
    // Serialize pruners and appenders on PostgreSQL as well as SQLite, then
    // acquire the floor row second. No allocated integer is evidence of loss.
    if (this.lockSequenceStmt.run().changes !== 1) throw new Error("Realtime sequence state is unavailable.");
  }

  private pruneThrough(throughSequence: number | null | undefined): number {
    if (typeof throughSequence !== "number" || throughSequence < 1) return 0;
    const deleted = this.pruneThroughStmt.run({ throughSequence }).changes;
    // The boundary names an existing event; the allocator lock keeps it stable
    // until deletion and this durable marker commit (or roll back) together.
    if (deleted > 0) this.recordRetentionFloorStmt.run({ throughSequence });
    return deleted;
  }
}

interface CompositeCursor {
  timestamp: string;
  key: string;
}

function assertRealtimeIdempotencyMatch(
  persisted: RealtimeEvent,
  input: { eventType: string; source: string; payload: Record<string, unknown> },
): void {
  if (
    persisted.eventType === input.eventType &&
    persisted.source === input.source &&
    stableJson(persisted.payload) === stableJson(input.payload)
  ) {
    return;
  }
  throw new Error(`Realtime delivery id ${persisted.eventId} was reused with a different payload.`);
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sortJson(entry));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortJson(entry)]),
  );
}

function parseCompositeCursor(cursor?: string): CompositeCursor | undefined {
  if (!cursor) {
    return undefined;
  }

  const separator = cursor.lastIndexOf("|");
  if (separator <= 0) {
    return {
      timestamp: cursor,
      key: "",
    };
  }

  const timestamp = cursor.slice(0, separator);
  const key = cursor.slice(separator + 1);
  if (!timestamp || !key) {
    return undefined;
  }

  return { timestamp, key };
}

function parseSequenceCursor(cursor?: string): number | undefined {
  if (!cursor || !/^\d+$/.test(cursor.trim())) {
    return undefined;
  }
  const value = Number.parseInt(cursor.trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRealtimeEventRow(value: unknown): value is RealtimeEventRow {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.event_id === "string" &&
    typeof value.sequence === "number" &&
    typeof value.event_type === "string" &&
    typeof value.source === "string" &&
    typeof value.payload_json === "string" &&
    typeof value.created_at === "string"
  );
}

function toRealtimeEventRows(value: unknown): RealtimeEventRow[] {
  return Array.isArray(value) ? value.filter(isRealtimeEventRow) : [];
}

function toSequenceStateRow(value: unknown): { last_sequence?: number } | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return typeof value.last_sequence === "number" || value.last_sequence === undefined
    ? { last_sequence: value.last_sequence as number | undefined }
    : undefined;
}

function toCountRow(value: unknown): { count?: number } | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return typeof value.count === "number" || value.count === undefined
    ? { count: value.count as number | undefined }
    : undefined;
}

function isRealtimeEventClass(value: string): value is NonNullable<RealtimeEvent["eventClass"]> {
  return value === "domain_fact" || value === "operational_signal" || value === "ui_notification";
}

function isRealtimeEventAuthority(value: string): value is NonNullable<RealtimeEvent["eventAuthority"]> {
  return value === "retained_stream" || value === "durable_history" || value === "derived_projection";
}

function parseRealtimePayload(raw: string): Record<string, unknown> {
  const parsed = safeJsonParse<unknown>(raw, {});
  return isRecord(parsed) ? parsed : {};
}

function mapRealtimeEventRow(row: RealtimeEventRow): RealtimeEvent {
  const payload = parseRealtimePayload(row.payload_json);
  return {
    eventId: row.event_id,
    sequence: Number(row.sequence),
    eventType: row.event_type,
    source: row.source,
    timestamp: row.created_at,
    ...extractRealtimeMetadata(payload),
    payload: stripRealtimeEnvelope(payload),
  };
}

function extractRealtimeMetadata(
  payload: Record<string, unknown>,
): Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links" | "correlationId" | "traceId" | "originSurface"> {
  const links = payload[REALTIME_EVENT_LINKS_KEY];
  return {
    eventClass:
      typeof payload[REALTIME_EVENT_CLASS_KEY] === "string" && isRealtimeEventClass(payload[REALTIME_EVENT_CLASS_KEY])
        ? payload[REALTIME_EVENT_CLASS_KEY]
        : undefined,
    eventAuthority:
      typeof payload[REALTIME_EVENT_AUTHORITY_KEY] === "string" &&
      isRealtimeEventAuthority(payload[REALTIME_EVENT_AUTHORITY_KEY])
        ? payload[REALTIME_EVENT_AUTHORITY_KEY]
        : undefined,
    links:
      links && typeof links === "object" && !Array.isArray(links)
        ? Object.fromEntries(
            Object.entries(links).filter(([, value]) => typeof value === "string" && value.trim().length > 0),
          )
        : undefined,
    correlationId: typeof payload.correlationId === "string" ? payload.correlationId : undefined,
    traceId: typeof payload.traceId === "string" ? payload.traceId : undefined,
    originSurface: typeof payload.originSurface === "string" ? payload.originSurface : undefined,
  };
}

function embedRealtimeEnvelope(
  payload: Record<string, unknown>,
  options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links">,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...stripRealtimeEnvelope(payload),
  };
  if (options?.eventClass) {
    next[REALTIME_EVENT_CLASS_KEY] = options.eventClass;
  }
  if (options?.eventAuthority) {
    next[REALTIME_EVENT_AUTHORITY_KEY] = options.eventAuthority;
  }
  if (options?.links) {
    const links = Object.fromEntries(
      Object.entries(options.links).filter(([, value]) => typeof value === "string" && value.trim().length > 0),
    );
    if (Object.keys(links).length > 0) {
      next[REALTIME_EVENT_LINKS_KEY] = links;
    }
  }
  return next;
}

function normalizeRealtimeEventOptions(
  eventType: string,
  source: string,
  payload: Record<string, unknown>,
  options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links">,
): Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links"> | undefined {
  if (requiresExplicitRealtimeMetadata(eventType, source)) {
    return requireExplicitRealtimeEventOptions(eventType, source, options);
  }
  const inferred = inferRealtimeEventMetadata(eventType, source, payload);
  const normalizedLinks = normalizeRealtimeLinks({
    ...(inferred.links ?? {}),
    ...(options?.links ?? {}),
  });
  const next = {
    eventClass: options?.eventClass ?? inferred.eventClass,
    eventAuthority: options?.eventAuthority ?? inferred.eventAuthority,
    links: normalizedLinks,
  };
  return next.eventClass || next.eventAuthority || next.links ? next : undefined;
}

function requireExplicitRealtimeEventOptions(
  eventType: string,
  source: string,
  options?: Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links">,
): Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links"> {
  const normalizedLinks = normalizeRealtimeLinks(options?.links);
  if (!options?.eventClass || !options?.eventAuthority || !normalizedLinks) {
    throw new Error(`Explicit realtime metadata is required for protected event ${source}:${eventType}.`);
  }
  return {
    eventClass: options.eventClass,
    eventAuthority: options.eventAuthority,
    links: normalizedLinks,
  };
}

function stripRealtimeEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  if (
    !(REALTIME_EVENT_CLASS_KEY in payload) &&
    !(REALTIME_EVENT_AUTHORITY_KEY in payload) &&
    !(REALTIME_EVENT_LINKS_KEY in payload)
  ) {
    return payload;
  }
  const next = { ...payload };
  delete next[REALTIME_EVENT_CLASS_KEY];
  delete next[REALTIME_EVENT_AUTHORITY_KEY];
  delete next[REALTIME_EVENT_LINKS_KEY];
  return next;
}

function inferRealtimeEventMetadata(
  eventType: string,
  source: string,
  payload: Record<string, unknown>,
): Pick<RealtimeEvent, "eventClass" | "eventAuthority" | "links"> {
  const links = normalizeRealtimeLinks({
    approvalId: pickString(payload, ["approvalId"]),
    sessionId: pickString(payload, ["sessionId"]),
    turnId: pickString(payload, ["turnId"]),
    runId: pickString(payload, ["runId", "durableRunId", "durable_run_id"]),
    taskId: pickString(payload, ["taskId"]),
    workspaceId: pickString(payload, ["workspaceId"]),
    connectorId: pickString(payload, ["connectorId"]),
    tokenId: pickString(payload, ["tokenId"]),
    messageId: pickString(payload, ["messageId"]),
  });
  return {
    eventClass: inferRealtimeEventClass(eventType, source),
    eventAuthority: inferRealtimeEventAuthority(eventType, source),
    links,
  };
}

function inferRealtimeEventClass(eventType: string, source: string): RealtimeEvent["eventClass"] {
  const haystack = `${eventType} ${source}`.toLowerCase();
  if (
    haystack.includes("approval_remote_action_ready") ||
    haystack.includes("auth_device_request_created") ||
    haystack.includes("replay_gap")
  ) {
    return "ui_notification";
  }
  if (
    haystack.includes("system") ||
    haystack.includes("cron") ||
    haystack.includes("durable") ||
    haystack.includes("connector") ||
    haystack.includes("integration") ||
    haystack.includes("memory")
  ) {
    return "operational_signal";
  }
  return "domain_fact";
}

function inferRealtimeEventAuthority(eventType: string, source: string): RealtimeEvent["eventAuthority"] {
  const haystack = `${eventType} ${source}`.toLowerCase();
  if (haystack.includes("projection") || haystack.includes("summary")) {
    return "derived_projection";
  }
  return "retained_stream";
}

function requiresExplicitRealtimeMetadata(eventType: string, source: string): boolean {
  const normalizedType = eventType.trim().toLowerCase();
  const normalizedSource = source.trim().toLowerCase();
  if (
    normalizedType === "approval_created" ||
    normalizedType === "approval_resolved" ||
    normalizedType === "session_event" ||
    normalizedType === "auth_device_request_created" ||
    normalizedType === "auth_device_request_resolved" ||
    normalizedType === "task_created" ||
    normalizedType === "task_updated" ||
    normalizedType === "task_deleted" ||
    normalizedType === "orchestration_event"
  ) {
    return true;
  }
  return normalizedSource === "orchestration";
}

function normalizeRealtimeLinks(links?: RealtimeEvent["links"]): RealtimeEvent["links"] {
  if (!links) {
    return undefined;
  }
  const normalized = Object.fromEntries(
    Object.entries(links).filter(([, value]) => typeof value === "string" && value.trim().length > 0),
  ) as Record<string, string>;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function pickString(payload: Record<string, unknown>, keys: string[]): string | undefined {
  const stack: object[] = [payload];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const record = current as Record<string, unknown>;
    for (const key of keys) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }
  return undefined;
}
