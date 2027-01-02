import { z } from "zod";
import { AgentAccessSchema } from "./agent-access.js";
import { AgentAppearanceSchema } from "./agent-appearance.js";
import { AgentModelSchema, AgentRunLimitsSchema } from "./agent-model.js";
import { AgentSpecialistSchema } from "./agent-specialist.js";
import type { AgentPresetDefaults, AgentProfileRecord } from "./agents.js";
import { canonicalJsonString } from "./canonical-json.js";
import { normalizeRunVariableSchema, type RunVariableSchema } from "./run-variables.js";

const text = z.string().trim().min(1);

const runVariableSchema = z.unknown().transform((value, context): RunVariableSchema => {
  try {
    return normalizeRunVariableSchema(value as RunVariableSchema);
  } catch (error) {
    context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid run variables." });
    return z.NEVER;
  }
});

const presetDefaultsSchema = z.strictObject({
  presetLabel: text.optional(),
  presetSummary: text.optional(),
  routeHint: z.enum(["chat", "cowork", "code"]).optional(),
  preferredProviderId: text.optional(),
  preferredModel: text.optional(),
  toolsPosture: z.enum(["safe_auto", "manual"]).optional(),
  knowledgeAttachmentIds: z.array(text).optional(),
  promptFraming: text.optional(),
  runVariableSchema: runVariableSchema.optional(),
  runVariableDefaults: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

/**
 * Everything an operator can change on an agent, as one saved version keeps it. A section is added here only
 * together with the runtime that honors it.
 */
export const AgentConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: text,
  title: text,
  summary: text,
  specialties: z.array(text),
  defaultTools: z.array(text),
  aliases: z.array(text),
  presetDefaults: presetDefaultsSchema.nullable(),
  /** Null means no custom instructions: a built-in role then follows the ones shipped with the installed release. */
  specialist: AgentSpecialistSchema.nullable(),
  /** These are left out when unset, so the hashes of versions saved before a section existed stay the same. */
  access: AgentAccessSchema.optional(),
  model: AgentModelSchema.optional(),
  limits: AgentRunLimitsSchema.optional(),
  appearance: AgentAppearanceSchema.optional(),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type AgentConfigField = Exclude<keyof AgentConfig, "schemaVersion">;

/** `recorded` is a profile as it was found, when its history began or after an older release changed it. */
export type AgentRevisionSource = "recorded" | "created" | "edited" | "restored" | "duplicated" | "imported";

export interface AgentRevisionSummary {
  agentId: string;
  revision: number;
  source: AgentRevisionSource;
  /** The version a restore or a copy started from. */
  origin?: { agentId: string; revision: number };
  /** Damaged, or saved by a newer release. It stays in the list but can't be opened, restored or compared. */
  unreadable?: true;
  /** What differs from the version before. Empty for the first one and next to an unreadable one. */
  changedFields: AgentConfigField[];
  /** Set by the Gateway. Absent when nobody was signed in or the change is older than the history. */
  actorId?: string;
  sha256: string;
  createdAt: string;
}

export interface AgentRevisionRecord extends AgentRevisionSummary {
  config: AgentConfig;
}

export interface AgentRevisionPage {
  items: AgentRevisionSummary[];
  /** Pass as `before` to read older versions. Absent on the last page. */
  nextBefore?: number;
}

export interface AgentProfileDuplicateInput {
  roleId: string;
  name?: string;
}

type ConfigurableProfile = Pick<
  AgentProfileRecord,
  | "name"
  | "title"
  | "summary"
  | "specialties"
  | "defaultTools"
  | "aliases"
  | "presetDefaults"
  | "specialist"
  | "specialistSource"
  | "access"
  | "model"
  | "limits"
  | "appearance"
>;

export function agentConfigFromProfile(profile: ConfigurableProfile): AgentConfig {
  return AgentConfigSchema.parse({
    schemaVersion: 1,
    name: profile.name,
    title: profile.title,
    summary: profile.summary,
    specialties: profile.specialties,
    defaultTools: profile.defaultTools,
    aliases: profile.aliases,
    presetDefaults: compactPreset(profile.presetDefaults),
    specialist: profile.specialistSource === "custom" ? profile.specialist : null,
    ...(profile.access === undefined ? {} : { access: profile.access }),
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.limits === undefined ? {} : { limits: profile.limits }),
    ...(profile.appearance === undefined ? {} : { appearance: profile.appearance }),
  });
}

export function changedAgentConfigFields(before: AgentConfig, after: AgentConfig): AgentConfigField[] {
  return (Object.keys(AgentConfigSchema.shape) as Array<keyof AgentConfig>).filter(
    (field): field is AgentConfigField =>
      field !== "schemaVersion" && canonicalJsonString(before[field]) !== canonicalJsonString(after[field]),
  );
}

/** An unset field and an empty list both mean "not set", so neither may look like a change. */
function compactPreset(preset: AgentPresetDefaults | undefined): AgentPresetDefaults | null {
  const entries = Object.entries(preset ?? {}).filter(
    ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
  );
  return entries.length ? (Object.fromEntries(entries) as AgentPresetDefaults) : null;
}
