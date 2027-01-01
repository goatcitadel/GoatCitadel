import { z } from "zod";
import type { ChatProviderFallbackPreference, ChatThinkingLevel } from "./chat.js";

const id = z.string().trim().min(1).max(200);
/** The same as a chat's own backup list, `MAX_CHAT_PROVIDER_FALLBACKS`. */
const MAX_FALLBACKS = 3;

export const AGENT_THINKING_LEVELS = [
  "off",
  "minimal",
  "standard",
  "extended",
  "deep",
  "max",
  "ultra",
] as const satisfies readonly ChatThinkingLevel[];

const fallbackSchema = z.strictObject({
  providerId: id,
  model: id,
  /** Whether work may move from a model on this computer to one outside it. */
  allowLocalToCloud: z.boolean(),
}) satisfies z.ZodType<ChatProviderFallbackPreference>;

/** What an agent prefers to run on. A missing part follows the chat, and then the global setting. */
export const AgentModelSchema = z
  .strictObject({
    providerId: id.optional(),
    model: id.optional(),
    thinkingLevel: z.enum(AGENT_THINKING_LEVELS).optional(),
    /** Tried in order in a chat, and only while backup models are switched on. */
    fallbacks: z.array(fallbackSchema).min(1).max(MAX_FALLBACKS).optional(),
    /** Whether a chat on a local model may hand this agent work on a model outside the computer. */
    allowLocalToCloud: z.literal(true).optional(),
  })
  .superRefine((value, context) => {
    const issue = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
    if (Boolean(value.providerId) !== Boolean(value.model)) {
      issue("model", "Choose a provider and a model together.");
    }
    if ((value.fallbacks || value.allowLocalToCloud) && !value.model) {
      issue("model", "Choose the agent's model first.");
    }
    if (!value.model && !value.thinkingLevel) issue("model", "Choose a model or a thinking level.");
    const targets = [value, ...(value.fallbacks ?? [])].map((target) =>
      JSON.stringify([target.providerId, target.model]),
    );
    if (new Set(targets).size !== targets.length) {
      issue("fallbacks", "Each backup model must differ from the agent's model and from the other backups.");
    }
  });

export type AgentModel = z.infer<typeof AgentModelSchema>;

/** Limits on one run. Any positive amount; a missing one doesn't limit. */
export const AgentRunLimitsSchema = z
  .strictObject({
    costUsd: z.number().positive().optional(),
    minutes: z.number().positive().optional(),
    toolCalls: z.number().int().positive().optional(),
  })
  .refine((limits) => Object.values(limits).some((value) => value !== undefined), {
    message: "Set at least one limit.",
  });

export type AgentRunLimits = z.infer<typeof AgentRunLimitsSchema>;
