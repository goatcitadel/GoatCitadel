import { z } from "zod";
import { AgentConfigSchema, type AgentConfig } from "./agent-config.js";
import { AGENT_THINKING_LEVELS, AgentModelSchema } from "./agent-model.js";

export const AGENT_FILE_FORMAT = "goatcitadel-agent";
export const AGENT_FILE_VERSION = 1;
/** Far more than an agent can fill. The Gateway and the file picker both check it. */
export const MAX_AGENT_FILE_BYTES = 256 * 1024;

/** What an exported agent never holds, in the words the file and the page use. */
export const AGENT_FILE_LEFT_OUT = [
  "credentials",
  "saved memories",
  "tool permissions and approvals",
  "activity and feedback",
  "test results",
  "earlier versions",
  "the composer preset",
  "permission to move work from a local model to a cloud model",
] as const;

const id = z.string().trim().min(1).max(200);

/**
 * The permission to leave this computer (`allowLocalToCloud`) belongs to one installation, so a file has no field for it
 * and one that asks for it is refused.
 */
const fileModelSchema = z.strictObject({
  providerId: id.optional(),
  model: id.optional(),
  thinkingLevel: z.enum(AGENT_THINKING_LEVELS).optional(),
  fallbacks: z
    .array(z.strictObject({ providerId: id, model: id }))
    .min(1)
    .optional(),
});

/** An allowlist: a setting added to agents later stays out of files until it is named here. */
export const AgentFileConfigSchema = AgentConfigSchema.pick({
  name: true,
  title: true,
  summary: true,
  specialties: true,
  defaultTools: true,
  aliases: true,
  specialist: true,
  access: true,
  limits: true,
  appearance: true,
}).extend({ model: fileModelSchema.optional() });
export type AgentFileConfig = z.infer<typeof AgentFileConfigSchema>;

/** One agent's configuration, to keep or to take to another installation. */
export const AgentFileSchema = z.strictObject({
  format: z.literal(AGENT_FILE_FORMAT),
  schemaVersion: z.literal(AGENT_FILE_VERSION),
  roleId: z.string().regex(/^(?!-)[a-z0-9_-]{1,80}(?<!-)$/u),
  config: AgentFileConfigSchema,
  leftOut: z.array(z.string().max(200)).max(50),
  /** Of everything above, as canonical JSON. It shows a change, not who made the file. */
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type AgentFile = z.infer<typeof AgentFileSchema>;

/** The text of a chosen file. The Gateway parses it, so what it checks is what was in the file. */
export const AgentFileReviewInputSchema = z.strictObject({ content: z.string().min(1) });
export type AgentFileReviewInput = z.infer<typeof AgentFileReviewInputSchema>;

export interface MissingAgentPart {
  kind: "model" | "tool" | "skill";
  /** What it is and what is wrong here, in a sentence. */
  reason: string;
}

/** What a file would become. Nothing is saved, switched on or installed. */
export interface AgentFileReview {
  roleId: string;
  /** Another agent here already has that ID, so this one needs a new ID. */
  roleIdTaken: boolean;
  /** An ID nobody uses here: the file's own when it is free. */
  freeRoleId: string;
  config: AgentConfig;
  missing: MissingAgentPart[];
}

export function agentFileConfig(config: AgentConfig): AgentFileConfig {
  const { name, title, summary, specialties, defaultTools, aliases, specialist, access, model, limits, appearance } =
    config;
  const { providerId, thinkingLevel, fallbacks } = model ?? {};
  return AgentFileConfigSchema.parse({
    name,
    title,
    summary,
    specialties,
    defaultTools,
    aliases,
    specialist,
    ...(access ? { access } : {}),
    ...(limits ? { limits } : {}),
    ...(appearance ? { appearance } : {}),
    ...(model
      ? {
          model: {
            ...(providerId ? { providerId } : {}),
            ...(model.model ? { model: model.model } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
            ...(fallbacks
              ? { fallbacks: fallbacks.map((backup) => ({ providerId: backup.providerId, model: backup.model })) }
              : {}),
          },
        }
      : {}),
  });
}

/** The same settings as an agent here would hold them. Throws when they break a rule agents have. */
export function agentConfigFromFile({ model, ...config }: AgentFileConfig): AgentConfig {
  return AgentConfigSchema.parse({
    ...config,
    schemaVersion: 1,
    presetDefaults: null,
    ...(model
      ? {
          model: AgentModelSchema.parse({
            ...model,
            ...(model.fallbacks
              ? { fallbacks: model.fallbacks.map((backup) => ({ ...backup, allowLocalToCloud: false })) }
              : {}),
          }),
        }
      : {}),
  });
}
