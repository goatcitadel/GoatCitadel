import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseClient } from "./db.js";
import type {
  HookActionConfig,
  HookCreateInput,
  HookDataScope,
  HookFailPolicy,
  HookMode,
  HookRecord,
  HookTrigger,
  HookUpdateInput,
} from "@goatcitadel/contracts";
import { ConflictError, ValidationError, deriveHookPhase } from "@goatcitadel/contracts";
import { safeJsonParse } from "./safe-json.js";

interface HookRow {
  hook_id: string;
  workspace_id: string;
  label: string;
  trigger: HookTrigger;
  mode: HookMode;
  enabled: number;
  priority: number;
  timeout_ms: number;
  fail_policy: HookFailPolicy;
  action_json: string;
  created_at: string;
  updated_at: string;
}

export class WorkspaceHookRepository {
  private readonly listStmt;
  private readonly getStmt;
  private readonly getByTriggerStmt;
  private readonly insertStmt;
  private readonly updateStmt;
  private readonly deleteStmt;

  public constructor(private readonly db: DatabaseClient) {
    this.listStmt = db.prepare(`
      SELECT *
      FROM workspace_hooks
      WHERE workspace_id = @workspaceId
      ORDER BY priority DESC, created_at ASC, hook_id ASC
      LIMIT @limit
    `);
    this.getStmt = db.prepare(`
      SELECT *
      FROM workspace_hooks
      WHERE workspace_id = @workspaceId
        AND hook_id = @hookId
    `);
    this.getByTriggerStmt = db.prepare(`
      SELECT *
      FROM workspace_hooks
      WHERE workspace_id = @workspaceId
        AND trigger = @trigger
        AND enabled = 1
      ORDER BY priority DESC, created_at ASC, hook_id ASC
      LIMIT @limit
    `);
    this.insertStmt = db.prepare(`
      INSERT INTO workspace_hooks (
        hook_id,
        workspace_id,
        label,
        trigger,
        mode,
        enabled,
        priority,
        timeout_ms,
        fail_policy,
        action_json,
        created_at,
        updated_at
      ) VALUES (
        @hookId,
        @workspaceId,
        @label,
        @trigger,
        @mode,
        @enabled,
        @priority,
        @timeoutMs,
        @failPolicy,
        @actionJson,
        @createdAt,
        @updatedAt
      )
    `);
    this.updateStmt = db.prepare(`
      UPDATE workspace_hooks
      SET
        label = COALESCE(@label, label),
        enabled = COALESCE(@enabled, enabled),
        priority = COALESCE(@priority, priority),
        timeout_ms = COALESCE(@timeoutMs, timeout_ms),
        fail_policy = COALESCE(@failPolicy, fail_policy),
        action_json = CASE WHEN @writeAction = 1 THEN @actionJson ELSE action_json END,
        updated_at = @updatedAt
      WHERE workspace_id = @workspaceId
        AND hook_id = @hookId
        AND (@writeAction = 0 OR action_json = @readActionJson)
    `);
    this.deleteStmt = db.prepare(`
      DELETE FROM workspace_hooks
      WHERE workspace_id = @workspaceId
        AND hook_id = @hookId
    `);
  }

  public list(workspaceId: string, limit = 200): HookRecord[] {
    const rows = toHookRows(
      this.listStmt.all({
        workspaceId,
        limit: clampLimit(limit),
      }),
    );
    return rows.map(mapHookRow);
  }

  public listByTrigger(workspaceId: string, trigger: HookTrigger, limit = 200): HookRecord[] {
    const rows = toHookRows(
      this.getByTriggerStmt.all({
        workspaceId,
        trigger,
        limit: clampLimit(limit),
      }),
    );
    return rows.map(mapHookRow);
  }

  public get(workspaceId: string, hookId: string): HookRecord {
    return mapHookRow(this.requireRow(workspaceId, hookId));
  }

  private requireRow(workspaceId: string, hookId: string): HookRow {
    const row = toHookRow(this.getStmt.get({ workspaceId, hookId }));
    if (!row) {
      throw new ValidationError({ message: `Unknown hook ${hookId}` });
    }
    return row;
  }

  public create(input: HookCreateInput, now = new Date().toISOString()): HookRecord {
    const hookId = `hook_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    this.insertStmt.run({
      hookId,
      workspaceId: input.workspaceId,
      label: normalizeLabel(input.label),
      trigger: input.trigger,
      mode: input.mode,
      enabled: input.enabled === false ? 0 : 1,
      priority: normalizePriority(input.priority),
      timeoutMs: normalizeTimeoutMs(input.timeoutMs),
      failPolicy: normalizeFailPolicy(input.failPolicy),
      actionJson: serializeAction(input.action, input.dataScope),
      createdAt: now,
      updatedAt: now,
    });
    return this.get(input.workspaceId, hookId);
  }

  /**
   * Writes only what `input` gives, so two edits of different things at once both count. `readAction` is the saved action
   * that a new one is based on, because it takes over the saved address or secret. When the hook has another one by now,
   * nothing is saved: the old secret would come back with the new action.
   */
  public update(
    workspaceId: string,
    hookId: string,
    input: HookUpdateInput,
    now = new Date().toISOString(),
    readAction?: HookActionConfig,
  ): HookRecord {
    const row = this.requireRow(workspaceId, hookId);
    const current = mapHookRow(row);
    if (readAction && !isDeepStrictEqual(readAction, current.action)) throw hookChanged();
    const { changes } = this.updateStmt.run({
      workspaceId,
      hookId,
      label: input.label === undefined ? null : normalizeLabel(input.label),
      enabled: input.enabled === undefined ? null : input.enabled ? 1 : 0,
      priority: input.priority === undefined ? null : normalizePriority(input.priority),
      timeoutMs: input.timeoutMs === undefined ? null : normalizeTimeoutMs(input.timeoutMs),
      failPolicy: input.failPolicy === undefined ? null : normalizeFailPolicy(input.failPolicy),
      writeAction: input.action !== undefined || input.dataScope !== undefined ? 1 : 0,
      actionJson: serializeAction(input.action ?? current.action, input.dataScope ?? current.dataScope),
      readActionJson: row.action_json,
      updatedAt: now,
    });
    if (changes === 0) throw hookChanged();
    return this.get(workspaceId, hookId);
  }

  public delete(workspaceId: string, hookId: string): boolean {
    const result = this.deleteStmt.run({ workspaceId, hookId });
    return Number(result.changes ?? 0) > 0;
  }
}

function hookChanged(): ConflictError {
  return new ConflictError({
    message: "This hook changed while you were editing it, so nothing was saved. Check it, then save again.",
  });
}

function mapHookRow(row: HookRow): HookRecord {
  const configuration = parseHookConfiguration(row.action_json);
  if (!configuration) {
    throw new ValidationError({ message: `Hook ${row.hook_id} has invalid action config` });
  }
  return {
    hookId: row.hook_id,
    workspaceId: row.workspace_id,
    label: row.label,
    trigger: row.trigger,
    phase: deriveHookPhase(row.trigger),
    mode: row.mode,
    enabled: row.enabled === 1,
    priority: row.priority,
    timeoutMs: row.timeout_ms,
    failPolicy: row.fail_policy,
    dataScope: configuration.dataScope,
    action: configuration.action,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseHookConfiguration(raw: string): { action: HookActionConfig; dataScope: HookDataScope } | undefined {
  const value = safeJsonParse<unknown>(raw, undefined);
  const dataScope: HookDataScope = isRecord(value) && value.dataScope === "content" ? "content" : "metadata";
  const action = isRecord(value) && isRecord(value.action) ? value.action : value;
  if (!isRecord(action)) {
    return undefined;
  }
  if (action.type === "managed_package" && isRecord(action.managedPackage)) {
    const packageId = action.managedPackage.packageId;
    const manifestHash = action.managedPackage.manifestHash;
    if (
      typeof packageId !== "string" ||
      !packageId.trim() ||
      typeof manifestHash !== "string" ||
      !manifestHash.trim()
    ) {
      return undefined;
    }
    return { action: { type: "managed_package", managedPackage: { packageId, manifestHash } }, dataScope };
  }
  if (action.type !== "webhook" || !isRecord(action.webhook)) {
    return undefined;
  }
  const url = action.webhook.url;
  const secret = action.webhook.secret;
  const secretRef = action.webhook.secretRef;
  if (
    typeof url !== "string" ||
    (secret !== undefined && typeof secret !== "string") ||
    (secretRef !== undefined && typeof secretRef !== "string")
  )
    return undefined;
  return {
    action: { type: "webhook", webhook: { url, ...(secret ? { secret } : {}), ...(secretRef ? { secretRef } : {}) } },
    dataScope,
  };
}

function normalizeLabel(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field: "label" });
  }
  return trimmed;
}

function normalizePriority(value?: number): number {
  const normalized = Math.floor(value ?? 100);
  return Math.max(-10_000, Math.min(10_000, normalized));
}

function normalizeTimeoutMs(value?: number): number {
  const normalized = Math.floor(value ?? 5_000);
  return Math.max(250, Math.min(60_000, normalized));
}

function normalizeFailPolicy(value?: HookFailPolicy): HookFailPolicy {
  return value ?? "open";
}

function normalizeAction(value: HookActionConfig): HookActionConfig {
  if (value.type === "managed_package") {
    const packageId = value.managedPackage?.packageId?.trim();
    const manifestHash = value.managedPackage?.manifestHash?.trim();
    if (!packageId || !manifestHash) {
      throw new ValidationError({ message: "Managed hook package requires packageId and manifestHash." });
    }
    return { type: "managed_package", managedPackage: { packageId, manifestHash } };
  }
  if (value.type !== "webhook") {
    throw new ValidationError({
      message: `Unsupported hook action type: ${String((value as { type?: unknown }).type)}`,
    });
  }
  const url = value.webhook?.url?.trim();
  if (!url) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field: "action.webhook.url" });
  }
  const secret = value.webhook.secret?.trim();
  const secretRef = value.webhook.secretRef?.trim();
  return {
    type: "webhook",
    webhook: {
      url,
      ...(secret ? { secret } : {}),
      ...(secretRef ? { secretRef } : {}),
    },
  };
}

function serializeAction(value: HookActionConfig, dataScope?: HookDataScope): string {
  return JSON.stringify({
    action: normalizeAction(value),
    dataScope: dataScope === "content" ? "content" : "metadata",
  });
}

function clampLimit(value: number): number {
  if (!Number.isFinite(value)) {
    return 200;
  }
  return Math.max(1, Math.min(1_000, Math.floor(value)));
}

function toHookRow(value: unknown): HookRow | undefined {
  return isHookRow(value) ? value : undefined;
}

function toHookRows(value: unknown): HookRow[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isHookRow);
}

function isHookRow(value: unknown): value is HookRow {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.hook_id === "string" &&
    typeof value.workspace_id === "string" &&
    typeof value.label === "string" &&
    typeof value.trigger === "string" &&
    typeof value.mode === "string" &&
    typeof value.enabled === "number" &&
    typeof value.priority === "number" &&
    typeof value.timeout_ms === "number" &&
    typeof value.fail_policy === "string" &&
    typeof value.action_json === "string" &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
