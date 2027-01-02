import {
  agentMemoryAccess,
  combineAgentToolCeilings,
  TOOL_GROUPS,
  type AgentAccess,
  type AgentReference,
  type AgentRunLimits,
  type AgentToolCeiling,
  type AgentToolCeilingLayer,
  type ChatMemoryMode,
  type ChatTurnFeatureReferences,
  type ChatTurnMemoryMode,
  type ToolPolicyActorContext,
} from "@goatcitadel/contracts";

/**
 * A list of allowed tools always keeps these: a turn needs them to find its tools, read its own context, ask the user
 * and return a result. None of them reaches outside the turn. `chat.tool_batch` runs other tools, each checked itself.
 */
export const TOOLS_EVERY_AGENT_KEEPS: readonly string[] = [
  "capabilities.search",
  "capabilities.describe",
  "capabilities.explain",
  "skills.read",
  "tool_artifact.read",
  "user_input.request",
  "submit_work_result",
  "time.now",
  "context.list",
  "context.grep",
  "context.query",
  "context.read_range",
  "chat.tool_batch",
];

/** One agent's saved limits in the form the Gateway enforces. Undefined when they limit nothing. */
export function agentLimitsLayer(
  { access, limits }: { access?: AgentAccess; limits?: AgentRunLimits },
  agent: Pick<AgentReference, "agentId" | "revision">,
): AgentToolCeilingLayer | undefined {
  const { tools, skills, memory } = access ?? {};
  const layer = {
    ...(tools?.mode === "only"
      ? { allow: [...new Set([...TOOLS_EVERY_AGENT_KEEPS, ...toolsInGroups(tools.groups), ...tools.names])] }
      : {}),
    ...(tools?.deny.length ? { deny: tools.deny } : {}),
    ...(tools?.alwaysAsk.length ? { alwaysAsk: tools.alwaysAsk } : {}),
    ...(skills?.mode === "only" ? { skills: skills.ids } : {}),
    ...(memory ? { memory } : {}),
    ...(memory === "own" ? { memoryOwner: agent.agentId } : {}),
    ...(limits ? { run: limits } : {}),
  };
  return Object.keys(layer).length > 0 ? { source: `agent:${agent.agentId}@${agent.revision}`, ...layer } : undefined;
}

export function ceilingOf(limits: AgentToolCeilingLayer | undefined): AgentToolCeiling | undefined {
  return limits && { version: 1, layers: [limits] };
}

interface LimitedTurn {
  featureAdmission?: { references: Pick<ChatTurnFeatureReferences, "agent" | "agentCeiling" | "agentTest"> };
}

/**
 * Every limit on one turn: the ones its request arrived with, such as a parent's, and the ones frozen from the chat's
 * agent. An unreadable value is returned as it is, so each check that reads it denies.
 */
export function turnAgentCeiling(
  policyContext: Pick<ToolPolicyActorContext, "agentCeiling"> | undefined,
  turn: LimitedTurn,
): AgentToolCeiling | undefined {
  return combineAgentToolCeilings(
    policyContext?.agentCeiling,
    turn.featureAdmission?.references.agentCeiling,
    ceilingOf(turn.featureAdmission?.references.agent?.limits),
  ) as AgentToolCeiling | undefined;
}

/** The policy context to hand on, so work the turn starts keeps the turn's limits. Unchanged when it has none. */
export function withTurnAgentLimits<T extends ToolPolicyActorContext | undefined>(
  policyContext: T,
  turn: LimitedTurn,
): T | ToolPolicyActorContext {
  return withCeiling(policyContext, turnAgentCeiling(policyContext, turn));
}

/**
 * Names the agent whose own notes the turn may use, from the admitted turn only. It replaces any name the context came
 * with, so a worker never gets its parent's. A test of an agent doesn't use its notes.
 */
export function withTurnNoteOwner(policyContext: ToolPolicyActorContext, turn: LimitedTurn): ToolPolicyActorContext {
  const { memoryOwnerAgentId: _inherited, ...rest } = policyContext;
  const { agent, agentTest } = turn.featureAdmission?.references ?? {};
  return agent && !agentTest ? { ...rest, memoryOwnerAgentId: agent.agentId } : rest;
}

export function withCeiling<T extends ToolPolicyActorContext | undefined>(
  policyContext: T,
  agentCeiling: AgentToolCeiling | undefined,
): T | ToolPolicyActorContext {
  return agentCeiling === undefined ? policyContext : { ...policyContext, agentCeiling };
}

/** The chat's memory setting for this turn, narrowed by its limits. The saved setting never changes. */
export function narrowMemoryMode(mode: ChatTurnMemoryMode, ceiling: unknown): ChatTurnMemoryMode {
  const { read, write } = agentMemoryAccess(ceiling);
  if (mode === "off" || !read) return "off";
  return write ? mode : "read_only";
}

/** The setting a chat can save for a turn's mode. An agent's limit is not one: it travels with the limits. */
export function chatMemorySetting(mode: ChatTurnMemoryMode): ChatMemoryMode {
  return mode === "read_only" ? "auto" : mode;
}

function toolsInGroups(groups: readonly string[]): string[] {
  return TOOL_GROUPS.filter((group) => groups.includes(group.id)).flatMap((group) => [...group.toolNames]);
}
