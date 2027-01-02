import { agentMemoryAccess, agentNoteAccess, readAgentToolCeiling } from "@goatcitadel/contracts";
import { matchesAnyToolPattern } from "./tool-patterns.js";

export const AGENT_CEILING_DENY_REASON = "agent_ceiling_deny";
/** Also a denial, but the agent's setup isn't the cause: the stored limits are damaged. */
export const AGENT_CEILING_UNREADABLE_REASON = "agent_ceiling_unreadable";
/** Every tool that saves to GoatCitadel's memory, and every one that reads it or earlier chats. */
const MEMORY_WRITE_TOOLS = ["memory.write", "memory.upsert"];
const MEMORY_READ_TOOLS = ["memory.read", "memory.search"];
const CHAT_READ_TOOLS = ["session.search", "session.history"];
/** A tool that would ask for approval, in work where nobody can answer. */
export const AGENT_CEILING_NO_APPROVALS_REASON = "agent_ceiling_approval_refused";
export const AGENT_CEILING_ASK_REASON = "agent_ceiling_requires_approval";

/**
 * Checks an agent's tool limits. `toolNames` are the tool's exact name and, for a connected service, its shared policy
 * name; a rule naming either one applies. `noteOwner` is the agent whose own notes this turn may use. The result only
 * denies or asks: the caller must never read it as an allow.
 */
export function evaluateAgentCeiling(
  value: unknown,
  toolNames: readonly string[],
  noteOwner?: string,
): { denied?: { code: string; reason: string }; asks: boolean; refusesApprovals?: boolean } {
  if (value === undefined) return { asks: false };
  const ceiling = readAgentToolCeiling(value);
  if (!ceiling)
    return {
      denied: { code: AGENT_CEILING_UNREADABLE_REASON, reason: "this agent's tool limits can't be read" },
      asks: false,
    };
  const matches = (patterns: readonly string[]) => toolNames.some((name) => matchesAnyToolPattern(patterns, name));
  const uses = (names: readonly string[]) => toolNames.some((name) => names.includes(name));
  const shared = agentMemoryAccess(ceiling);
  const own = agentNoteAccess(ceiling, noteOwner);
  const memoryBlocked =
    (!shared.write && !own.write && uses(MEMORY_WRITE_TOOLS)) ||
    (!shared.read && !own.read && uses(MEMORY_READ_TOOLS)) ||
    (!shared.read && uses(CHAT_READ_TOOLS));
  const blocked = ceiling.layers.some(
    (layer) => matches(layer.deny ?? []) || (layer.allow !== undefined && !matches(layer.allow)),
  );
  if (blocked || memoryBlocked)
    return {
      denied: { code: AGENT_CEILING_DENY_REASON, reason: "this agent isn't set up to use this tool" },
      asks: false,
    };
  return {
    asks: ceiling.layers.some((layer) => matches(layer.alwaysAsk ?? [])),
    refusesApprovals: ceiling.layers.some((layer) => layer.approvals === "refuse"),
  };
}
