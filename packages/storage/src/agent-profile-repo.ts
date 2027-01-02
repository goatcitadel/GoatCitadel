import { randomUUID } from "node:crypto";
import type { DatabaseClient } from "./db.js";
import type {
  AgentAccess,
  AgentAppearance,
  AgentConfig,
  AgentModel,
  AgentPresetDefaults,
  AgentLifecycleStatus,
  AgentProfileArchiveInput,
  AgentProfileCreateInput,
  AgentProfileDuplicateInput,
  AgentProfileRecord,
  AgentProfileUpdateInput,
  AgentRevisionPage,
  AgentRevisionRecord,
  AgentRunLimits,
  AgentSpecialist,
  BuiltinAgentProfileSeed,
} from "@goatcitadel/contracts";
import {
  AgentAccessSchema,
  AgentAppearanceSchema,
  agentConfigFromProfile,
  AgentModelSchema,
  AgentRunLimitsSchema,
  AgentSpecialistSchema,
  BUILTIN_AGENT_PROFILES,
  changedAgentConfigFields,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "@goatcitadel/contracts";
import { normalizeRunVariableSchema, validateRunVariableBindings } from "@goatcitadel/contracts";
import { AgentProfileRevisionStore, type AgentRevisionChange } from "./agent-profile-revision-store.js";
import { safeJsonParse } from "./safe-json.js";

interface AgentProfileRow {
  agent_id: string;
  role_id: string;
  name: string;
  title: string;
  summary: string;
  specialties_json: string;
  default_tools_json: string;
  aliases_json: string;
  preset_defaults_json: string | null;
  access_json: string | null;
  model_json: string | null;
  limits_json: string | null;
  appearance_json: string | null;
  is_builtin: number;
  lifecycle_status: AgentLifecycleStatus;
  archived_at: string | null;
  archived_by: string | null;
  archive_reason: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
}

export interface AgentUsage {
  agentId: string;
  runs: number;
  lastRunAt: string;
}

export class AgentProfileRepository {
  private readonly revisions: AgentProfileRevisionStore;
  private readonly listStmt;
  private readonly getStmt;
  private readonly getByRoleIdStmt;
  private readonly insertStmt;
  private readonly updateStmt;
  private readonly archiveStmt;
  private readonly restoreStmt;
  private readonly deleteStmt;
  private readonly deleteNotesStmt;
  private readonly seedStmt;
  private readonly lockStmt;
  private readonly setRevisionStmt;

  public constructor(private readonly db: DatabaseClient) {
    this.revisions = new AgentProfileRevisionStore(db);
    this.listStmt = db.prepare(`
      SELECT * FROM agent_profiles
      WHERE (
        @view = 'all'
        OR (@view = 'active' AND lifecycle_status = 'active')
        OR (@view = 'archived' AND lifecycle_status = 'archived')
      )
      ORDER BY is_builtin DESC, updated_at DESC, role_id ASC
      LIMIT @limit
    `);

    this.getStmt = db.prepare("SELECT * FROM agent_profiles WHERE agent_id = ?");
    this.getByRoleIdStmt = db.prepare("SELECT * FROM agent_profiles WHERE role_id = ?");

    this.insertStmt = db.prepare(`
      INSERT INTO agent_profiles (
        agent_id, role_id, name, title, summary,
        specialties_json, default_tools_json, aliases_json, preset_defaults_json, access_json,
        model_json, limits_json, appearance_json, is_builtin, lifecycle_status,
        archived_at, archived_by, archive_reason,
        created_at, updated_at
      ) VALUES (
        @agentId, @roleId, @name, @title, @summary,
        @specialtiesJson, @defaultToolsJson, @aliasesJson, @presetDefaultsJson, @accessJson,
        @modelJson, @limitsJson, @appearanceJson, @isBuiltin, @lifecycleStatus,
        @archivedAt, @archivedBy, @archiveReason,
        @createdAt, @updatedAt
      )
    `);

    this.updateStmt = db.prepare(`
      UPDATE agent_profiles
      SET
        name = @name,
        title = @title,
        summary = @summary,
        specialties_json = @specialtiesJson,
        default_tools_json = @defaultToolsJson,
        aliases_json = @aliasesJson,
        preset_defaults_json = @presetDefaultsJson,
        access_json = @accessJson,
        model_json = @modelJson,
        limits_json = @limitsJson,
        appearance_json = @appearanceJson,
        updated_at = @updatedAt
      WHERE agent_id = @agentId AND updated_at = @expectedUpdatedAt
    `);

    // Holds the row until the transaction ends, so two writers cannot save the same version number.
    this.lockStmt = db.prepare("UPDATE agent_profiles SET revision = revision WHERE agent_id = ?");
    this.setRevisionStmt = db.prepare("UPDATE agent_profiles SET revision = @revision WHERE agent_id = @agentId");

    this.archiveStmt = db.prepare(`
      UPDATE agent_profiles
      SET
        lifecycle_status = 'archived',
        archived_at = @archivedAt,
        archived_by = @archivedBy,
        archive_reason = @archiveReason,
        updated_at = @updatedAt
      WHERE agent_id = @agentId
    `);

    this.restoreStmt = db.prepare(`
      UPDATE agent_profiles
      SET
        lifecycle_status = 'active',
        archived_at = NULL,
        archived_by = NULL,
        archive_reason = NULL,
        updated_at = @updatedAt
      WHERE agent_id = @agentId
    `);

    this.deleteStmt = db.prepare("DELETE FROM agent_profiles WHERE agent_id = ?");
    this.deleteNotesStmt = db.prepare("DELETE FROM agent_notes WHERE agent_id = ?");

    this.seedStmt = db.prepare(`
      INSERT INTO agent_profiles (
        agent_id, role_id, name, title, summary,
        specialties_json, default_tools_json, aliases_json, preset_defaults_json,
        is_builtin, lifecycle_status,
        created_at, updated_at
      ) VALUES (
        @agentId, @roleId, @name, @title, @summary,
        @specialtiesJson, @defaultToolsJson, @aliasesJson, @presetDefaultsJson,
        1, 'active',
        @createdAt, @updatedAt
      )
      ON CONFLICT DO NOTHING
    `);
  }

  public seedBuiltins(seeds: BuiltinAgentProfileSeed[], now = new Date().toISOString()): void {
    for (const seed of seeds) {
      this.seedStmt.run({
        agentId: seed.agentId,
        roleId: seed.roleId,
        name: seed.name,
        title: seed.title,
        summary: seed.summary,
        specialtiesJson: serializeArray(seed.specialties),
        defaultToolsJson: serializeArray(seed.defaultTools),
        aliasesJson: serializeArray(seed.aliases),
        presetDefaultsJson: serializePresetDefaults(seed.presetDefaults),
        createdAt: now,
        updatedAt: now,
      });
    }
    this.recordMissingRevisions();
  }

  public list(view: AgentLifecycleStatus | "all" = "active", limit = 500): AgentProfileRecord[] {
    const rows = toAgentProfileRows(
      this.listStmt.all({
        view,
        limit: Math.max(1, Math.min(2000, Math.floor(limit))),
      }),
    );
    return rows.map(mapRow);
  }

  public get(agentId: string): AgentProfileRecord {
    const row = toAgentProfileRow(this.getStmt.get(agentId));
    if (!row) {
      throw new NotFoundError({ entity: "Agent profile", id: agentId });
    }
    return mapRow(row);
  }

  public find(agentId: string): AgentProfileRecord | undefined {
    const row = toAgentProfileRow(this.getStmt.get(agentId));
    return row ? mapRow(row) : undefined;
  }

  public getByRoleId(roleId: string): AgentProfileRecord | undefined {
    const row = toAgentProfileRow(this.getByRoleIdStmt.get(roleId));
    return row ? mapRow(row) : undefined;
  }

  /** Work admitted with each agent, tests aside. An agent without any is left out. */
  public readUsage(): AgentUsage[] {
    return this.db
      .prepare(
        `SELECT agent_id, COUNT(*) AS runs, MAX(created_at) AS last_run_at FROM agent_executions
         WHERE origin <> 'test' GROUP BY agent_id`,
      )
      .all<{ agent_id: string; runs: number | string; last_run_at: string }>()
      .map((row) => ({ agentId: row.agent_id, runs: Number(row.runs), lastRunAt: row.last_run_at }));
  }

  public listRevisions(agentId: string, limit = 50, before?: number): AgentRevisionPage {
    this.get(agentId);
    return this.revisions.page(agentId, Math.max(1, Math.min(200, Math.floor(limit))), before);
  }

  public getRevision(agentId: string, revision: number): AgentRevisionRecord {
    return this.revisions.get(agentId, revision);
  }

  public create(
    input: AgentProfileCreateInput,
    now = new Date().toISOString(),
    change: AgentRevisionChange = { source: "created" },
  ): AgentProfileRecord {
    return this.db.transaction("immediate", () => this.insertRecorded(input, now, change));
  }

  private insertRecorded(input: AgentProfileCreateInput, now: string, change: AgentRevisionChange): AgentProfileRecord {
    const created = this.insert(input, now);
    this.revisions.add(created.agentId, created.revision, agentConfigFromProfile(created), change, now);
    return created;
  }

  /** Copies the settings into a new custom agent. Aliases stay behind: they identify the original. */
  public duplicate(
    agentId: string,
    input: AgentProfileDuplicateInput,
    actorId?: string,
    now = new Date().toISOString(),
  ): AgentProfileRecord {
    return this.db.transaction("immediate", () => {
      // Records an older release's edit first, so the origin names the settings that are copied.
      const original = this.lockAndRecord(agentId);
      return this.insertRecorded(
        {
          roleId: input.roleId,
          name: input.name ?? original.name,
          title: original.title,
          summary: original.summary,
          specialties: original.specialties,
          defaultTools: original.defaultTools,
          presetDefaults: original.presetDefaults,
          specialist: original.specialist,
          access: original.access,
          model: original.model,
          limits: original.limits,
          appearance: original.appearance,
        },
        now,
        { source: "duplicated", actorId, origin: { agentId, revision: original.revision } },
      );
    });
  }

  /** Puts back an earlier version as a new one, so the versions in between are kept. */
  public restoreRevision(
    agentId: string,
    revision: number,
    expectedUpdatedAt: string,
    actorId?: string,
    now = new Date().toISOString(),
  ): AgentProfileRecord {
    const {
      schemaVersion: _schemaVersion,
      presetDefaults,
      access = null,
      model = null,
      limits = null,
      appearance = null,
      ...config
    } = this.revisions.get(agentId, revision).config;
    // A version without a section had none, so restoring it must clear what was added since.
    const sections = { access, model, limits, appearance };
    const settings = { ...config, ...sections, presetDefaults: presetDefaults ?? {}, expectedUpdatedAt };
    return this.update(agentId, settings, now, { source: "restored", actorId, origin: { agentId, revision } });
  }

  private insert(input: AgentProfileCreateInput, now: string): AgentProfileRecord {
    const roleId = normalizeRoleId(input.roleId);
    if (this.getByRoleId(roleId)) {
      throw new ConflictError({ code: "ALREADY_EXISTS", message: `Agent role ${roleId} already exists` });
    }

    const agentId = randomUUID();
    this.insertStmt.run({
      agentId,
      roleId,
      name: sanitizeRequired(input.name, "name"),
      title: sanitizeRequired(input.title, "title"),
      summary: sanitizeRequired(input.summary, "summary"),
      specialtiesJson: serializeArray(input.specialties ?? []),
      defaultToolsJson: serializeArray(input.defaultTools ?? []),
      aliasesJson: serializeArray(input.aliases ?? []),
      presetDefaultsJson: serializePresetDefaults(input.presetDefaults, input.specialist),
      accessJson: serializeSection(AgentAccessSchema, input.access),
      modelJson: serializeSection(AgentModelSchema, input.model),
      limitsJson: serializeSection(AgentRunLimitsSchema, input.limits),
      appearanceJson: serializeSection(AgentAppearanceSchema, input.appearance),
      isBuiltin: 0,
      lifecycleStatus: "active",
      archivedAt: null,
      archivedBy: null,
      archiveReason: null,
      createdAt: now,
      updatedAt: now,
    });
    return this.get(agentId);
  }

  public update(
    agentId: string,
    input: AgentProfileUpdateInput,
    now = new Date().toISOString(),
    change: AgentRevisionChange = { source: "edited" },
  ): AgentProfileRecord {
    return this.db.transaction("immediate", () => {
      const current = this.lockAndRecord(agentId);
      const saved = this.write(current, input, now);
      const config = agentConfigFromProfile(saved);
      const before = readableConfig(current);
      if (before && !changedAgentConfigFields(before, config).length) return saved;
      const revision = this.revisions.next(agentId, current.revision);
      this.setRevisionStmt.run({ agentId, revision });
      this.revisions.add(agentId, revision, config, change, saved.updatedAt);
      return { ...saved, revision };
    });
  }

  private write(current: AgentProfileRecord, input: AgentProfileUpdateInput, now: string): AgentProfileRecord {
    const { agentId } = current;
    const override = current.specialistSource === "custom" ? current.specialist : undefined;
    const result = this.updateStmt.run({
      agentId,
      expectedUpdatedAt: input.expectedUpdatedAt ?? current.updatedAt,
      name: input.name !== undefined ? sanitizeRequired(input.name, "name") : current.name,
      title: input.title !== undefined ? sanitizeRequired(input.title, "title") : current.title,
      summary: input.summary !== undefined ? sanitizeRequired(input.summary, "summary") : current.summary,
      specialtiesJson:
        input.specialties !== undefined ? serializeArray(input.specialties) : serializeArray(current.specialties),
      defaultToolsJson:
        input.defaultTools !== undefined ? serializeArray(input.defaultTools) : serializeArray(current.defaultTools),
      aliasesJson: input.aliases !== undefined ? serializeArray(input.aliases) : serializeArray(current.aliases),
      presetDefaultsJson: serializePresetDefaults(
        input.presetDefaults !== undefined ? input.presetDefaults : current.presetDefaults,
        input.specialist === undefined ? override : (input.specialist ?? undefined),
      ),
      accessJson: serializeSection(AgentAccessSchema, input.access === undefined ? current.access : input.access),
      modelJson: serializeSection(AgentModelSchema, input.model === undefined ? current.model : input.model),
      limitsJson: serializeSection(AgentRunLimitsSchema, input.limits === undefined ? current.limits : input.limits),
      appearanceJson: serializeSection(
        AgentAppearanceSchema,
        input.appearance === undefined ? current.appearance : input.appearance,
      ),
      updatedAt: nextUpdatedAt(current.updatedAt, now),
    });
    if (result.changes !== 1) {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "The agent profile changed. Refresh it and review your edits.",
      });
    }
    return this.get(agentId);
  }

  private recordMissingRevisions(): void {
    const ids = this.db.prepare("SELECT agent_id FROM agent_profiles").all<{ agent_id: string }>();
    for (const { agent_id: agentId } of ids) {
      if (this.isRecorded(agentId)) continue;
      this.db.transaction("immediate", () => this.lockAndRecord(agentId));
    }
  }

  private isRecorded(agentId: string): boolean {
    let current: AgentProfileRecord;
    try {
      current = this.get(agentId);
    } catch {
      // A damaged profile must not stop the Gateway from starting. Opening it reports the problem.
      return true;
    }
    const config = readableConfig(current);
    return !config || this.revisions.compare(agentId, current.revision, config) === "same";
  }

  /**
   * A profile from before the history began has no version yet. One that an older release edited no longer matches its
   * newest version. Record both as found, so no settings an operator saved are lost.
   */
  private lockAndRecord(agentId: string): AgentProfileRecord {
    this.lockStmt.run(agentId);
    const current = this.get(agentId);
    const config = readableConfig(current);
    // Settings that can't be saved must not block the edit that replaces them.
    if (!config || this.revisions.compare(agentId, current.revision, config) === "same") return current;
    const revision = this.revisions.next(agentId, current.revision);
    this.setRevisionStmt.run({ agentId, revision });
    this.revisions.add(agentId, revision, config, { source: "recorded" }, current.updatedAt);
    return { ...current, revision };
  }

  public archive(agentId: string, input: AgentProfileArchiveInput, now = new Date().toISOString()): AgentProfileRecord {
    const current = this.get(agentId);
    if (current.lifecycleStatus === "archived") {
      return current;
    }
    this.archiveStmt.run({
      agentId,
      archivedAt: now,
      archivedBy: sanitizeOptional(input.archivedBy),
      archiveReason: sanitizeOptional(input.archiveReason),
      updatedAt: nextUpdatedAt(current.updatedAt, now),
    });
    return this.get(agentId);
  }

  public restore(agentId: string, now = new Date().toISOString()): AgentProfileRecord {
    const current = this.get(agentId);
    if (current.lifecycleStatus === "active") {
      return current;
    }
    this.restoreStmt.run({
      agentId,
      updatedAt: nextUpdatedAt(current.updatedAt, now),
    });
    return this.get(agentId);
  }

  public hardDelete(agentId: string): boolean {
    const current = this.find(agentId);
    if (!current) {
      return false;
    }
    if (current.isBuiltin) {
      throw new ConflictError({ code: "STATE_CONFLICT", message: "Built-in agents cannot be hard deleted" });
    }
    // A later agent could get the same ID, and must not find this one's notes.
    this.db.transaction("immediate", () => {
      this.deleteStmt.run(agentId);
      this.deleteNotesStmt.run(agentId);
    });
    return true;
  }
}

/** Nothing when an older release or a hand edit left a value that today's settings don't allow. */
function readableConfig(profile: AgentProfileRecord): AgentConfig | undefined {
  try {
    return agentConfigFromProfile(profile);
  } catch {
    return undefined;
  }
}

function mapRow(row: AgentProfileRow): AgentProfileRecord {
  // Built-ins are seeded once. Resolve current defaults by both immutable identifiers
  // so upgrades neither rewrite existing profiles nor activate a matching custom name.
  const settings = row.preset_defaults_json
    ? safeJsonParse<(AgentPresetDefaults & { specialist?: unknown }) | null>(row.preset_defaults_json, null)
    : null;
  const override = settings?.specialist === undefined ? undefined : AgentSpecialistSchema.parse(settings.specialist);
  const builtin =
    row.is_builtin === 1
      ? BUILTIN_AGENT_PROFILES.find((seed) => seed.agentId === row.agent_id && seed.roleId === row.role_id)
      : undefined;
  const specialist = override ?? builtin?.specialist;
  return {
    agentId: row.agent_id,
    revision: row.revision,
    roleId: row.role_id,
    name: row.name,
    title: row.title,
    summary: row.summary,
    specialties: parseStringArray(row.specialties_json),
    defaultTools: parseStringArray(row.default_tools_json),
    aliases: parseStringArray(row.aliases_json),
    presetDefaults: parsePresetDefaults(settings),
    ...(specialist
      ? { specialist: { ...specialist }, specialistSource: override ? ("custom" as const) : ("builtin" as const) }
      : {}),
    ...(row.access_json === null ? {} : { access: readSection<AgentAccess>(row.access_json) }),
    ...(row.model_json === null ? {} : { model: readSection<AgentModel>(row.model_json) }),
    ...(row.limits_json === null ? {} : { limits: readSection<AgentRunLimits>(row.limits_json) }),
    ...(row.appearance_json === null ? {} : { appearance: readSection<AgentAppearance>(row.appearance_json) }),
    isBuiltin: row.is_builtin === 1,
    editable: true,
    lifecycleStatus: row.lifecycle_status,
    archivedAt: row.archived_at ?? undefined,
    archivedBy: row.archived_by ?? undefined,
    archiveReason: row.archive_reason ?? undefined,
    status: "idle",
    sessionCount: 0,
    activeSessions: 0,
    lastUpdatedAt: undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeRoleId(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/g, "");
  if (!normalized) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field: "roleId" });
  }
  return normalized;
}

function sanitizeRequired(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field });
  }
  return trimmed;
}

function sanitizeOptional(value?: string): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function serializeArray(values: string[]): string {
  const deduped = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  return JSON.stringify(deduped);
}

function parseStringArray(value: string): string[] {
  const parsed = safeJsonParse<unknown>(value, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") {
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || out.includes(trimmed)) {
      continue;
    }
    out.push(trimmed);
  }
  return out;
}

// Keep the override beside the preset in the existing JSON column. It must never
// turn a specialist into a composer preset or replace a preset's variable bindings.
function serializePresetDefaults(value: AgentPresetDefaults = {}, specialist?: AgentSpecialist): string | null {
  const normalized: AgentPresetDefaults & { specialist?: AgentSpecialist } = {
    specialist: specialist === undefined ? undefined : AgentSpecialistSchema.parse(specialist),
    presetLabel: sanitizeOptional(value.presetLabel) ?? undefined,
    presetSummary: sanitizeOptional(value.presetSummary) ?? undefined,
    routeHint: value.routeHint,
    preferredProviderId: sanitizeOptional(value.preferredProviderId) ?? undefined,
    preferredModel: sanitizeOptional(value.preferredModel) ?? undefined,
    toolsPosture: value.toolsPosture,
    knowledgeAttachmentIds: value.knowledgeAttachmentIds?.map((item) => item.trim()).filter(Boolean),
    promptFraming: sanitizeOptional(value.promptFraming) ?? undefined,
    runVariableSchema: value.runVariableSchema ? normalizeRunVariableSchema(value.runVariableSchema) : undefined,
    runVariableDefaults: value.runVariableSchema
      ? validateRunVariableBindings(value.runVariableSchema, value.runVariableDefaults ?? {}, {
          allowMissingRequired: true,
        }).bindings
      : undefined,
  };
  if (Object.values(normalized).every((item) => item === undefined || (Array.isArray(item) && item.length === 0))) {
    return null;
  }
  return JSON.stringify(normalized);
}

function serializeSection(schema: { parse(value: unknown): unknown }, value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(schema.parse(value));
}

/** Kept as found when it can't be read. The settings then fail their check, so the agent can't run without its limits. */
function readSection<T>(json: string): T {
  return (safeJsonParse<unknown>(json, null) ?? "unreadable") as T;
}

function parsePresetDefaults(parsed: AgentPresetDefaults | null): AgentPresetDefaults | undefined {
  if (!parsed || typeof parsed !== "object" || !Object.keys(parsed).some((key) => key !== "specialist")) {
    return undefined;
  }
  return {
    presetLabel: sanitizeOptional(parsed.presetLabel) ?? undefined,
    presetSummary: sanitizeOptional(parsed.presetSummary) ?? undefined,
    routeHint: parsed.routeHint,
    preferredProviderId: sanitizeOptional(parsed.preferredProviderId) ?? undefined,
    preferredModel: sanitizeOptional(parsed.preferredModel) ?? undefined,
    toolsPosture: parsed.toolsPosture,
    knowledgeAttachmentIds: parsed.knowledgeAttachmentIds?.map((item) => item.trim()).filter(Boolean) ?? [],
    promptFraming: sanitizeOptional(parsed.promptFraming) ?? undefined,
    ...(parsed.runVariableSchema
      ? {
          runVariableSchema: normalizeRunVariableSchema(parsed.runVariableSchema),
          runVariableDefaults: validateRunVariableBindings(parsed.runVariableSchema, parsed.runVariableDefaults ?? {}, {
            allowMissingRequired: true,
          }).bindings,
        }
      : {}),
  };
}

function toAgentProfileRow(value: unknown): AgentProfileRow | undefined {
  return isAgentProfileRow(value) ? value : undefined;
}

function toAgentProfileRows(value: unknown): AgentProfileRow[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isAgentProfileRow);
}

function isAgentProfileRow(value: unknown): value is AgentProfileRow {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.agent_id === "string" &&
    typeof value.role_id === "string" &&
    typeof value.name === "string" &&
    typeof value.title === "string" &&
    typeof value.summary === "string" &&
    typeof value.specialties_json === "string" &&
    typeof value.default_tools_json === "string" &&
    typeof value.aliases_json === "string" &&
    (typeof value.preset_defaults_json === "string" || value.preset_defaults_json === null) &&
    (typeof value.access_json === "string" || value.access_json === null) &&
    (typeof value.model_json === "string" || value.model_json === null) &&
    (typeof value.limits_json === "string" || value.limits_json === null) &&
    (typeof value.appearance_json === "string" || value.appearance_json === null) &&
    typeof value.is_builtin === "number" &&
    typeof value.lifecycle_status === "string" &&
    (typeof value.archived_at === "string" || value.archived_at === null) &&
    (typeof value.archived_by === "string" || value.archived_by === null) &&
    (typeof value.archive_reason === "string" || value.archive_reason === null) &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string" &&
    typeof value.revision === "number"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The stale-edit check compares this value, so it must never repeat or go back. */
function nextUpdatedAt(current: string, now: string): string {
  return Date.parse(now) <= Date.parse(current) ? new Date(Date.parse(current) + 1).toISOString() : now;
}
