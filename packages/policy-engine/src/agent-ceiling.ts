import { readAgentToolCeiling } from "@goatcitadel/contracts";
import { matchesAnyToolPattern } from "./tool-patterns.js";

export const AGENT_CEILING_DENY_REASON = "agent_ceiling_deny";
/** Also a denial, but the agent's setup isn't the cause: the stored limits are damaged. */
export const AGENT_CEILING_UNREADABLE_REASON = "agent_ceiling_unreadable";
export const AGENT_CEILING_ASK_REASON = "agent_ceiling_requires_approval";

/**
 * Checks an agent's tool limits. `toolNames` are the tool's exact name and, for a connected service, its shared policy
 * name; a rule naming either one applies. The result only denies or asks: the caller must never read it as an allow.
 */
export function evaluateAgentCeiling(
  value: unknown,
  toolNames: readonly string[],
): { denied?: { code: string; reason: string }; asks: boolean } {
  if (value === undefined) return { asks: false };
  const ceiling = readAgentToolCeiling(value);
  if (!ceiling)
    return {
      denied: { code: AGENT_CEILING_UNREADABLE_REASON, reason: "this agent's tool limits can't be read" },
      asks: false,
    };
  const matches = (patterns: readonly string[]) => toolNames.some((name) => matchesAnyToolPattern(patterns, name));
  const blocked = ceiling.layers.some(
    (layer) => matches(layer.deny ?? []) || (layer.allow !== undefined && !matches(layer.allow)),
  );
  if (blocked)
    return {
      denied: { code: AGENT_CEILING_DENY_REASON, reason: "this agent isn't set up to use this tool" },
      asks: false,
    };
  return { asks: ceiling.layers.some((layer) => matches(layer.alwaysAsk ?? [])) };
}
