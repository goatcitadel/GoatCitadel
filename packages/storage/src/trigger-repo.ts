import type { TriggerDeliveryRecord, TriggerRecord } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";
import {
  ConflictError,
  TRIGGER_DAILY_RUN_CAP,
  TRIGGER_DISPATCH_PENDING,
  triggerEventType,
  type CronEventSource,
} from "@goatcitadel/contracts";
import { EvidenceEnvelopeRepository } from "./evidence-envelope-repo.js";
import { SystemSettingsRepository } from "./system-settings-repo.js";
import { triggerListSearchPattern } from "./trigger-list-search.js";

type TriggerActorScope = { workspaceId: string; actorId: string };

export type TriggerScope = { workspaceId: string; triggerId: string };
export type TriggerSettings = Pick<
  TriggerRecord,
  "enabled" | "secretRef" | "jobId" | "maxPerMinute" | "dailyRunCap" | "includeFields"
>;

export type RecordTriggerDeliveryInput = Omit<TriggerDeliveryRecord, "outcome"> & {
  workspaceId: string;
  outcome: "accepted" | "rejected";
};

export type RecordTriggerDeliveryResult =
  | { outcome: "inserted" | "duplicate"; delivery: TriggerDeliveryRecord }
  | { outcome: "not_found" };

interface TriggerRow {
  trigger_id: string;
  workspace_id: string;
  kind: TriggerRecord["kind"];
  enabled: number | bigint | string;
  secret_ref: string | null;
  job_id: string;
  max_per_minute: number | bigint | string;
  daily_run_cap: number | bigint | string;
  include_fields_json: string | null;
  revision: number | bigint | string;
  created_by: string;
  created_at: string;
}

interface DeliveryRow {
  delivery_id: string;
  trigger_id: string;
  event_id: string;
  received_at: string;
  outcome: RecordTriggerDeliveryInput["outcome"];
  reason: string | null;
  evidence_artifact_id: string | null;
}

const SCOPED_DELIVERIES = `
  SELECT d.* FROM trigger_deliveries d JOIN trigger_records t ON t.trigger_id = d.trigger_id
  WHERE t.workspace_id = ? AND d.trigger_id = ?
`;
const WEBHOOK_SECRET_PREFIX = "keychain:goatcitadel:trigger:";

export class TriggerRepository {
  public constructor(private readonly db: DatabaseClient) {}

  public create(input: Omit<TriggerRecord, "revision">): TriggerRecord {
    requireId(input.triggerId, "triggerId");
    requireId(input.workspaceId, "workspaceId");
    requireId(input.createdBy, "createdBy");
    requireUtcTimestamp(input.createdAt, "createdAt");
    if (input.kind !== "webhook" && input.kind !== "gmail") throw new TypeError("Invalid trigger kind");
    const row = this.db
      .prepare(
        `
      INSERT INTO trigger_records
        (trigger_id, workspace_id, kind, enabled, secret_ref, job_id, max_per_minute, daily_run_cap,
         include_fields_json, revision, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) RETURNING *
    `,
      )
      .get<TriggerRow>(
        input.triggerId,
        input.workspaceId,
        input.kind,
        ...settingsParams(input.kind, input),
        input.createdBy,
        input.createdAt,
      );
    if (!row) throw new Error("Trigger insert returned no row");
    return toTrigger(row);
  }

  public get(scope: TriggerScope): TriggerRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM trigger_records WHERE workspace_id = ? AND trigger_id = ?")
      .get<TriggerRow>(scope.workspaceId, scope.triggerId);
    return row && toTrigger(row);
  }

  /** Signed webhook ingress discovers scope from the globally unique trigger ID. */
  public getEnabledWebhookById(triggerId: string): TriggerRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM trigger_records WHERE trigger_id = ? AND kind = 'webhook' AND enabled = 1")
      .get<TriggerRow>(triggerId);
    return row && toTrigger(row);
  }

  /** Internal scheduler scan. Mailbox authority is resolved separately for each trigger. */
  public listEnabledGmailTriggers(afterTriggerId: string, limit: number): TriggerRecord[] {
    return this.db
      .prepare(
        "SELECT * FROM trigger_records WHERE kind = 'gmail' AND enabled = 1 AND trigger_id > ? ORDER BY trigger_id LIMIT ?",
      )
      .all<TriggerRow>(afterTriggerId, boundedLimit(limit))
      .map(toTrigger);
  }

  public getDelivery(scope: TriggerScope, eventId: string): TriggerDeliveryRecord | undefined {
    const row = this.db
      .prepare(SCOPED_DELIVERIES + " AND d.event_id = ?")
      .get<DeliveryRow>(scope.workspaceId, scope.triggerId, eventId);
    return row && toDelivery(row);
  }

  public list(workspaceId: string): TriggerRecord[] {
    return this.db
      .prepare("SELECT * FROM trigger_records WHERE workspace_id = ? ORDER BY trigger_id")
      .all<TriggerRow>(workspaceId)
      .map(toTrigger);
  }

  public listByActor(scope: TriggerActorScope, limit: number, search?: string): TriggerRecord[] {
    const pattern = triggerListSearchPattern(search);
    const limitParam = boundedLimit(limit);
    if (!pattern) {
      return this.db
        .prepare("SELECT * FROM trigger_records WHERE workspace_id = ? AND created_by = ? ORDER BY trigger_id LIMIT ?")
        .all<TriggerRow>(scope.workspaceId, scope.actorId, limitParam)
        .map(toTrigger);
    }

    const jobWorkspace =
      this.db.dialect === "postgres"
        ? "(gc_try_parse_jsonb(j.action_config_json) #>> '{agentTurn,workspaceId}')"
        : "json_extract(CASE WHEN json_valid(j.action_config_json) THEN j.action_config_json ELSE '{}' END, '$.agentTurn.workspaceId')";
    return this.db
      .prepare(
        `SELECT t.* FROM trigger_records t
         LEFT JOIN cron_jobs j ON j.job_id = t.job_id AND ${jobWorkspace} = t.workspace_id
         WHERE t.workspace_id = @workspaceId AND t.created_by = @actorId
           AND (LOWER(t.trigger_id) LIKE LOWER(@pattern) ESCAPE '!'
             OR LOWER(j.name) LIKE LOWER(@pattern) ESCAPE '!')
         ORDER BY t.trigger_id LIMIT @limit`,
      )
      .all<TriggerRow>({ ...scope, pattern, limit: limitParam })
      .map(toTrigger);
  }

  public listLatestDeliveriesByActor(scope: TriggerActorScope, limit: number): TriggerDeliveryRecord[] {
    return this.db
      .prepare(
        `SELECT d.* FROM trigger_records t JOIN trigger_deliveries d ON d.trigger_id = t.trigger_id
         WHERE t.workspace_id = ? AND t.created_by = ?
         ORDER BY d.received_at DESC, d.delivery_id DESC LIMIT ?`,
      )
      .all<DeliveryRow>(scope.workspaceId, scope.actorId, boundedLimit(limit))
      .map(toDelivery);
  }

  public update(scope: TriggerScope, expectedRevision: number, settings: TriggerSettings): TriggerRecord | undefined {
    const current = this.get(scope);
    if (!current || current.revision !== expectedRevision) return undefined;
    const row = this.db
      .prepare(
        `
      UPDATE trigger_records SET enabled = ?, secret_ref = ?, job_id = ?, max_per_minute = ?,
        daily_run_cap = ?, include_fields_json = ?, revision = revision + 1
      WHERE workspace_id = ? AND trigger_id = ? AND revision = ? RETURNING *
    `,
      )
      .get<TriggerRow>(...settingsParams(current.kind, settings), scope.workspaceId, scope.triggerId, expectedRevision);
    return row && toTrigger(row);
  }

  public recordDelivery(
    input: RecordTriggerDeliveryInput,
    expectedRevision?: number,
    expectedKind: TriggerRecord["kind"] = "webhook",
    observeDuplicate = false,
  ): RecordTriggerDeliveryResult {
    requireId(input.workspaceId, "workspaceId");
    requireId(input.triggerId, "triggerId");
    requireId(input.deliveryId, "deliveryId");
    requireId(input.eventId, "eventId");
    requireUtcTimestamp(input.receivedAt, "receivedAt");
    if (input.outcome !== "accepted" && input.outcome !== "rejected") throw new TypeError("Invalid delivery outcome");

    return this.db.transaction("immediate", () => {
      // Credentials or trigger settings may have changed while verification awaited
      // the keychain. Hold the trigger row through receipt insertion and readback.
      if (expectedRevision !== undefined) {
        const lock = this.db.dialect === "postgres" ? " FOR UPDATE" : "";
        const eligible = this.db
          .prepare(
            "SELECT trigger_id FROM trigger_records WHERE workspace_id = ? AND trigger_id = ?" +
              " AND revision = ? AND kind = ? AND enabled = 1" +
              lock,
          )
          .get(input.workspaceId, input.triggerId, expectedRevision, expectedKind);
        if (!eligible) return { outcome: "not_found" };
      }
      const { changes } = this.db
        .prepare(
          `
        INSERT INTO trigger_deliveries
          (delivery_id, trigger_id, event_id, received_at, outcome, reason, evidence_artifact_id)
        SELECT ?, trigger_id, ?, ?, ?, ?, ? FROM trigger_records
        WHERE workspace_id = ? AND trigger_id = ?
        ON CONFLICT (trigger_id, event_id) DO NOTHING
      `,
        )
        .run(
          input.deliveryId,
          input.eventId,
          input.receivedAt,
          input.outcome,
          input.reason ?? null,
          input.evidenceArtifactId ?? null,
          input.workspaceId,
          input.triggerId,
        );
      const row = this.db
        .prepare(`${SCOPED_DELIVERIES} AND d.event_id = ?`)
        .get<DeliveryRow>(input.workspaceId, input.triggerId, input.eventId);
      if (!row) {
        if (changes) throw new Error("Inserted trigger delivery could not be read back");
        return { outcome: "not_found" };
      }
      if (!changes && observeDuplicate) {
        // A space in the receipt key is reserved: signed event IDs never contain whitespace.
        // Keep one observation per canonical event so retries cannot multiply stored rows.
        this.db
          .prepare(
            `
          INSERT INTO trigger_deliveries
            (delivery_id, trigger_id, event_id, received_at, outcome, reason)
          VALUES (?, ?, ?, ?, 'rejected', 'duplicate_event')
          ON CONFLICT (trigger_id, event_id) DO UPDATE SET received_at = excluded.received_at
          WHERE excluded.received_at > trigger_deliveries.received_at
        `,
          )
          .run(input.deliveryId, input.triggerId, "duplicate " + input.eventId, input.receivedAt);
      }
      return { outcome: changes ? "inserted" : "duplicate", delivery: toDelivery(row) };
    });
  }

  public listPendingDispatch(afterDeliveryId: string, limit: number): TriggerDeliveryRecord[] {
    return this.db
      .prepare(
        "SELECT * FROM trigger_deliveries WHERE reason = ? AND outcome = 'accepted' AND delivery_id > ? ORDER BY delivery_id LIMIT ?",
      )
      .all<DeliveryRow>(TRIGGER_DISPATCH_PENDING, afterDeliveryId, boundedLimit(limit))
      .map(toDelivery);
  }

  public settlePendingDispatch(triggerId: string, deliveryId: string, rejection?: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE trigger_deliveries SET outcome = ?, reason = ? WHERE trigger_id = ? AND delivery_id = ? AND reason = ?",
        )
        .run(rejection ? "rejected" : "accepted", rejection ?? null, triggerId, deliveryId, TRIGGER_DISPATCH_PENDING)
        .changes === 1
    );
  }

  public validateCronDispatchSource(source: CronEventSource, jobId: string, jobRevision: number): boolean {
    return this.readCronDispatchTrigger(source, jobId, jobRevision, false) !== undefined;
  }

  /** Owns the UTC-day debit. Call only inside the canonical cron admission transaction. */
  public reserveCronDispatch(
    source: CronEventSource,
    jobId: string,
    jobRevision: number,
    readDebitTime: () => string,
  ): boolean {
    const trigger = this.readCronDispatchTrigger(source, jobId, jobRevision, true);
    if (!trigger) throw new ConflictError({ message: "Trigger delivery no longer owns this cron admission." });
    const state = new SystemSettingsRepository(this.db);
    const now = readDebitTime();
    const day = now.slice(0, 10);
    const key = "trigger:daily-runs:" + trigger.triggerId + ":" + day;
    const previous = state.get<number>(key);
    const count = previous?.value ?? 0;
    if (!Number.isSafeInteger(count) || count < 0 || count >= trigger.dailyRunCap) {
      if (!this.settlePendingDispatch(trigger.triggerId, source.eventId, TRIGGER_DAILY_RUN_CAP)) {
        throw new ConflictError({ message: "Trigger delivery is no longer pending." });
      }
      return false;
    }
    if (!state.compareAndSet(key, previous, count + 1, now)) {
      throw new ConflictError({ message: "Trigger daily run reservation changed." });
    }
    return true;
  }

  private readCronDispatchTrigger(
    source: CronEventSource,
    jobId: string,
    jobRevision: number,
    lock: boolean,
  ): TriggerRecord | undefined {
    const suffix = lock && this.db.dialect === "postgres" ? " FOR UPDATE" : "";
    const row = this.db
      .prepare("SELECT * FROM trigger_records WHERE workspace_id = ? AND trigger_id = ? AND enabled = 1" + suffix)
      .get<TriggerRow>(source.workspaceId, source.sourceConnectionId);
    if (!row) return undefined;
    const trigger = toTrigger(row);
    if (
      trigger.jobId !== jobId ||
      trigger.revision !== source.triggerRevision ||
      triggerEventType(trigger.kind) !== source.eventType ||
      !source.evidenceArtifactId
    )
      return undefined;
    const delivery = this.db
      .prepare(
        "SELECT * FROM trigger_deliveries WHERE trigger_id = ? AND delivery_id = ? AND outcome = 'accepted'" +
          (lock ? " AND reason = ?" + suffix : ""),
      )
      .get<DeliveryRow>(trigger.triggerId, source.eventId, ...(lock ? [TRIGGER_DISPATCH_PENDING] : []));
    if (delivery?.evidence_artifact_id !== source.evidenceArtifactId) return undefined;
    const evidence = new EvidenceEnvelopeRepository(this.db).get(source.evidenceArtifactId);
    if (
      evidence?.eventKind !== "trigger_delivery" ||
      evidence.workspaceId !== trigger.workspaceId ||
      evidence.payloadHash !== source.payloadHash ||
      evidence.metadata.trustLevel !== "untrusted_external" ||
      evidence.metadata.triggerId !== trigger.triggerId ||
      evidence.metadata.triggerRevision !== trigger.revision ||
      evidence.metadata.jobId !== jobId ||
      evidence.metadata.jobRevision !== jobRevision ||
      evidence.metadata.quotedFields !== source.quotedFields
    )
      return undefined;
    return trigger;
  }

  public listRecentDeliveries(scope: TriggerScope, limit: number): TriggerDeliveryRecord[] {
    return this.db
      .prepare(`${SCOPED_DELIVERIES} ORDER BY d.received_at DESC, d.delivery_id DESC LIMIT ?`)
      .all<DeliveryRow>(scope.workspaceId, scope.triggerId, boundedLimit(limit))
      .map(toDelivery);
  }
}

function toTrigger(row: TriggerRow): TriggerRecord {
  return {
    triggerId: row.trigger_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    enabled: Number(row.enabled) === 1,
    secretRef: row.secret_ref,
    jobId: row.job_id,
    maxPerMinute: Number(row.max_per_minute),
    dailyRunCap: Number(row.daily_run_cap),
    ...(row.include_fields_json === null ? {} : { includeFields: JSON.parse(row.include_fields_json) as string[] }),
    revision: Number(row.revision),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function toDelivery(row: DeliveryRow): TriggerDeliveryRecord {
  return {
    deliveryId: row.delivery_id,
    triggerId: row.trigger_id,
    eventId: row.event_id,
    receivedAt: row.received_at,
    outcome: row.outcome,
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.evidence_artifact_id === null ? {} : { evidenceArtifactId: row.evidence_artifact_id }),
  };
}

function settingsParams(kind: TriggerRecord["kind"], settings: TriggerSettings) {
  requireId(settings.jobId, "jobId");
  requirePositiveInteger(settings.maxPerMinute, "maxPerMinute");
  requirePositiveInteger(settings.dailyRunCap, "dailyRunCap");
  if (typeof settings.enabled !== "boolean") throw new TypeError("enabled must be a boolean");
  if (
    kind === "webhook" &&
    (!settings.secretRef?.startsWith(WEBHOOK_SECRET_PREFIX) ||
      !settings.secretRef.slice(WEBHOOK_SECRET_PREFIX.length).trim())
  )
    throw new TypeError("Webhook triggers require a trigger keychain reference");
  if (kind === "gmail" && settings.secretRef !== null)
    throw new TypeError("Gmail triggers use the existing OAuth connection");
  if (
    settings.includeFields !== undefined &&
    (!Array.isArray(settings.includeFields) || settings.includeFields.some((field) => typeof field !== "string"))
  )
    throw new TypeError("includeFields must be an array of strings");
  return [
    settings.enabled ? 1 : 0,
    settings.secretRef,
    settings.jobId,
    settings.maxPerMinute,
    settings.dailyRunCap,
    settings.includeFields === undefined ? null : JSON.stringify(settings.includeFields),
  ];
}

function boundedLimit(limit: number): number {
  if (!Number.isSafeInteger(limit)) throw new TypeError("limit must be an integer");
  return Math.min(100, Math.max(1, limit));
}

function requireId(value: string, field: string): void {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new TypeError(`${field} must be a nonempty identifier without NUL characters`);
  }
}

function requirePositiveInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${field} must be a positive safe integer`);
}

function requireUtcTimestamp(value: string, field: string): void {
  const date = new Date(value);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString() !== value
  ) {
    throw new TypeError(`${field} must be a canonical ISO UTC timestamp`);
  }
}
