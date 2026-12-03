import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseClient, DbStatement, DbTransactionMode } from "./db.js";
import { PostgresAuditLog } from "./postgres-audit-log.js";
import { runWithRequestAttribution } from "./request-attribution.js";

interface StoredAuditRow {
  stream_name: string;
  event_id: string;
  event_sequence: number;
  occurred_at: string;
  actor_id: string | null;
  payload: unknown;
}

test("PostgresAuditLog strips null bytes from JSONB payloads before insert", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);

  await log.append("tool_invocations", {
    actorId: "agent-1",
    detail: "bad\u0000value",
    nested: {
      "bad\u0000key": "still\u0000bad",
    },
  });

  assert.equal(db.rows.length, 1);
  const stored = db.rows[0];
  assert.ok(stored);
  assert.equal(String(stored.payload).includes("\\u0000"), false);
});

test("PostgresAuditLog strips lone surrogate escapes from JSONB payloads before insert", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);

  await log.append("tool_invocations", {
    actorId: "agent-1",
    detail: "bad\ud800value",
    nested: {
      "bad\udc00key": "still\udc00bad",
      validPair: "smile \ud83d\ude00",
    },
  });

  assert.equal(db.rows.length, 1);
  const stored = db.rows[0];
  assert.ok(stored);
  assert.equal(String(stored.payload).includes("\\ud800"), false);
  assert.equal(String(stored.payload).includes("\\udc00"), false);
  assert.equal(String(stored.payload).includes("😀"), true);
});

test("PostgresAuditLog preserves literal Unicode escape text", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);
  const literal = "\\u0000 \\ud800 \\udc00";

  await log.append("tool_invocations", { detail: literal });

  assert.equal((await log.list("tool_invocations"))[0]?.detail, literal);
});

test("PostgresAuditLog rejects payload keys that would collide during sanitization", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);

  await assert.rejects(log.append("tool_invocations", {
    nested: { "bad\u0000key": "first", badkey: "second" },
  }), /keys that would collide/);

  assert.deepEqual(db.rows, []);
});

test("PostgresAuditLog lists JSON strings, object payloads, and skips malformed payload rows", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);

  db.rows.push(
    auditRow({ event_id: "event-empty", event_sequence: 1, payload: "" }),
    auditRow({ event_id: "event-object", event_sequence: 2, payload: { direct: true } }),
    auditRow({ event_id: "event-json", event_sequence: 3, payload: '{"parsed":true}' }),
    auditRow({ event_id: "event-scalar", event_sequence: 4, payload: '"scalar"' }),
    auditRow({ event_id: "event-bad-json", event_sequence: 5, payload: "{not-json" }),
    auditRow({ event_id: "event-array", event_sequence: 6, payload: [{ array: true }] }),
    auditRow({ event_id: "event-array-json", event_sequence: 7, payload: "[{}]" }),
    auditRow({ event_id: "event-number", event_sequence: 8, payload: 1 }),
    auditRow({ event_id: "event-boolean", event_sequence: 9, payload: true }),
  );

  const listed = await log.list("tool_invocations");

  assert.deepEqual(listed, [{ direct: true }, { parsed: true }]);
  assert.deepEqual(await log.listRecent("tool_invocations", 10), listed);
});

test("PostgresAuditLog rejects invalid text-column values before inserting", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);

  await assert.rejects(log.append("tool_invocations", { actorId: "bad\u0000actor" }), /Audit actor ID/);
  await assert.rejects(log.append("tool_invocations", { eventId: "bad\ud800identifier" }), /Audit event ID/);
  await assert.rejects(log.append("tool_invocations", { timestamp: "bad\u0000timestamp" }), /Audit timestamp/);
  assert.deepEqual(db.rows, []);
});

test("PostgresAuditLog appends without actor attribution and sanitizes arrays", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);

  await log.append("tool_invocations", {
    eventId: "event-array",
    values: ["ok", "bad\u0000value"],
  });

  assert.equal(db.rows[0]?.actor_id, null);
  assert.equal(String(db.rows[0]?.payload).includes("\\u0000"), false);
});

test("PostgresAuditLog fills request attribution and falls back when sequence rows are missing", async () => {
  const db = new InMemoryAuditDb();
  db.omitNextSequenceRow = true;
  const log = new PostgresAuditLog(db);

  await runWithRequestAttribution(
    {
      correlationId: "corr-attribution",
      traceId: "trace-attribution",
      originSurface: "code",
      actorId: "operator-1",
      deviceId: "device-1",
      grantId: "grant-1",
      companionSessionId: "companion-1",
    },
    () =>
      log.append("tool_invocations", {
        eventId: "event-attribution",
        detail: "from attribution",
      }),
  );

  assert.equal(db.rows[0]?.event_sequence, 1);
  assert.equal(db.rows[0]?.actor_id, "operator-1");
  const payload = JSON.parse(String(db.rows[0]?.payload)) as Record<string, unknown>;
  assert.equal(payload.correlationId, "corr-attribution");
  assert.equal(payload.traceId, "trace-attribution");
  assert.equal(payload.originSurface, "code");
  assert.equal(payload.deviceId, "device-1");
  assert.equal(payload.grantId, "grant-1");
  assert.equal(payload.companionSessionId, "companion-1");
});

test("PostgresAuditLog dedupes delivery ids and uses captured occurrence attribution", async () => {
  const db = new InMemoryAuditDb();
  const log = new PostgresAuditLog(db);
  const options = {
    deliveryId: "approval-observability:approval-1:resolve-audit",
    occurredAt: "2026-07-10T11:00:00.000Z",
    attribution: { actorId: "operator-original", traceId: "trace-original" },
  };

  await log.append("approvals", { event: "approval.resolve", approvalId: "approval-1" }, options);
  await runWithRequestAttribution({ actorId: "wrong-retry-actor" }, () =>
    log.append("approvals", { event: "approval.resolve", approvalId: "approval-1" }, options),
  );

  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0]?.event_id, options.deliveryId);
  assert.equal(db.rows[0]?.occurred_at, options.occurredAt);
  assert.equal(db.rows[0]?.actor_id, "operator-original");
  const payload = JSON.parse(String(db.rows[0]?.payload)) as Record<string, unknown>;
  assert.equal(payload.traceId, "trace-original");
  assert.equal(payload.deliveryId, options.deliveryId);
});

function auditRow(overrides: Partial<StoredAuditRow>): StoredAuditRow {
  return {
    stream_name: "tool_invocations",
    event_id: "event",
    event_sequence: 1,
    occurred_at: "2026-02-27T10:00:00.000Z",
    actor_id: null,
    payload: "{}",
    ...overrides,
  };
}

class InMemoryAuditDb implements DatabaseClient {
  public readonly dialect = "postgres" as const;
  public readonly rows: StoredAuditRow[] = [];
  public omitNextSequenceRow = false;
  public readonly materializedRowCounts: number[] = [];

  public prepare(sql: string): DbStatement {
    if (sql.includes("pg_advisory_xact_lock")) {
      return { run: () => ({ changes: 0 }), get: () => undefined, all: () => [] };
    }
    if (sql.includes("COALESCE(MAX(event_sequence), 0) + 1")) {
      return {
        run: () => ({ changes: 0 }),
        get: <T = unknown>(streamName: unknown) => {
          if (this.omitNextSequenceRow) {
            this.omitNextSequenceRow = false;
            return undefined as T;
          }
          return {
            next_sequence:
              this.rows
                .filter((row) => row.stream_name === streamName)
                .reduce((max, row) => Math.max(max, row.event_sequence), 0) + 1,
          } as T;
        },
        all: () => [],
      };
    }
    if (sql.includes("INSERT INTO audit_events")) {
      return {
        run: (params: unknown) => {
          const input = params as Record<string, unknown>;
          if (
            this.rows.some(
              (row) => row.stream_name === String(input.streamName) && row.event_id === String(input.eventId),
            )
          ) {
            return { changes: 0 };
          }
          this.rows.push({
            stream_name: String(input.streamName),
            event_id: String(input.eventId),
            event_sequence: Number(input.eventSequence),
            occurred_at: String(input.occurredAt),
            actor_id: typeof input.actorId === "string" ? input.actorId : null,
            payload: String(input.payload),
          });
          return { changes: 1 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (sql.includes("SELECT") && sql.includes("payload") && sql.includes("FROM audit_events")) {
      return {
        run: () => ({ changes: 0 }),
        get: () => undefined,
        all: <T = unknown>(input: unknown) => {
          const params = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : undefined;
          const streamName = params?.streamName ?? input;
          let rows = this.rows.filter((row) => row.stream_name === streamName);
          if (params?.beforeSequence !== undefined)
            rows = rows.filter((row) => row.event_sequence < Number(params.beforeSequence));
          rows.sort((a, b) =>
            sql.includes("event_sequence DESC")
              ? b.event_sequence - a.event_sequence
              : a.event_sequence - b.event_sequence,
          );
          if (sql.includes("LIMIT") && params) rows = rows.slice(0, Number(params.limit));
          this.materializedRowCounts.push(rows.length);
          return rows.map((row) => ({ payload: row.payload, event_sequence: row.event_sequence })) as T[];
        },
      };
    }
    throw new Error(`Unexpected SQL in audit test double: ${sql}`);
  }

  public exec(_sql: string): void {}

  public close(): void {}

  public transaction<T>(_mode: DbTransactionMode, callback: () => T): T {
    return callback();
  }
}

test("PostgresAuditLog recent reads stop before materializing old history", async () => {
  const db = new InMemoryAuditDb();
  for (let sequence = 1; sequence <= 10_000; sequence += 1) {
    db.rows.push(auditRow({ event_id: `event-${sequence}`, event_sequence: sequence, payload: { sequence } }));
  }
  const recent = await new PostgresAuditLog(db).listRecent("tool_invocations", 5);
  assert.deepEqual(
    recent.map((row) => row.sequence),
    [9_996, 9_997, 9_998, 9_999, 10_000],
  );
  assert.ok(
    db.materializedRowCounts.every((count) => count <= 256),
    "recent reads must bound each SQL result",
  );
  assert.ok(
    db.materializedRowCounts.reduce((total, count) => total + count, 0) <= 256,
    "stop once enough recent matches are found",
  );
});

test("PostgresAuditLog recent paging preserves sparse matches and skips malformed payloads", async () => {
  const db = new InMemoryAuditDb();
  for (let sequence = 1; sequence <= 2_000; sequence += 1) {
    db.rows.push(
      auditRow({
        event_id: `event-${sequence}`,
        event_sequence: sequence,
        payload: sequence === 2_000 ? "{malformed" : JSON.stringify({ sequence, match: sequence % 300 === 0 }),
      }),
    );
  }
  const recent = await new PostgresAuditLog(db).listRecent("tool_invocations", 3, (row) => row.match === true);
  assert.deepEqual(
    recent.map((row) => row.sequence),
    [1_200, 1_500, 1_800],
  );
  assert.ok(
    db.materializedRowCounts.every((count) => count <= 256),
    "sparse reads must use bounded pages",
  );
  assert.ok(
    db.materializedRowCounts.reduce((total, count) => total + count, 0) < 2_000,
    "do not scan older history after the third match",
  );
});
