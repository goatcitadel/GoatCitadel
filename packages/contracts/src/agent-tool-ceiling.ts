import { z } from "zod";
import { AgentMemoryAccessSchema, type AgentMemoryAccess } from "./agent-access.js";
import { AgentRunLimitsSchema, type AgentRunLimits } from "./agent-model.js";

/** One agent's (or one test level's) limits. Patterns use the tool policy's `*` wildcard. */
export interface AgentToolCeilingLayer {
  /** Who set it, for example `agent:qa@5` or `test:read_only`. */
  source: string;
  /** Only these tools. Absent inherits everything; an empty list means no tools. */
  allow?: string[];
  deny?: string[];
  /** The operator is asked every time; no grant or mode clears it. */
  alwaysAsk?: string[];
  /** Only these skill IDs. Absent inherits every skill the workspace allows. */
  skills?: string[];
  memory?: AgentMemoryAccess;
  /** The agent whose notes `own` means. Without it, `own` allows no memory. */
  memoryOwner?: string;
  /** Limits on the cost, minutes and tool calls of one run. */
  run?: AgentRunLimits;
  /** Refuse a tool that would need an approval, because nobody is there to answer. */
  approvals?: "refuse";
}

/**
 * Server-written limits on tools, skills, memory and the size of a run. Each use must pass every layer, so adding a layer can only narrow access. It never allows
 * a tool on its own: normal policy, Wards, grants and approvals still apply.
 */
export interface AgentToolCeiling {
  version: 1;
  layers: AgentToolCeilingLayer[];
}

/** The policy engine matches no pattern longer than this, so a longer deny would silently do nothing. */
const MAX_PATTERN_LENGTH = 512;
const patternsSchema = z.array(z.string().max(MAX_PATTERN_LENGTH).regex(/\S/)).max(2_000);
export const AgentToolCeilingLayerSchema = z.strictObject({
  source: z.string().trim().min(1).max(256),
  allow: patternsSchema.optional(),
  deny: patternsSchema.optional(),
  alwaysAsk: patternsSchema.optional(),
  skills: patternsSchema.optional(),
  memory: AgentMemoryAccessSchema.optional(),
  memoryOwner: z.string().trim().min(1).max(256).optional(),
  run: AgentRunLimitsSchema.optional(),
  approvals: z.literal("refuse").optional(),
});
export const AgentToolCeilingSchema = z.strictObject({
  version: z.literal(1),
  layers: z
    .array(AgentToolCeilingLayerSchema)
    // No upper bound: each delegation level can add a layer, and only the Gateway writes them.
    .min(1),
});

/** The ceiling, or undefined when the value can't be read. A caller holding a present value must then deny. */
export function readAgentToolCeiling(value: unknown): AgentToolCeiling | undefined {
  const parsed = AgentToolCeilingSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Joins ceilings; undefined ones are skipped. When one can't be read, that value is returned as it is, so the policy
 * engine still sees a present, unreadable ceiling and denies.
 */
export function combineAgentToolCeilings(...values: unknown[]): unknown {
  const layers = new Map<string, AgentToolCeilingLayer>();
  for (const value of values) {
    if (value === undefined) continue;
    const ceiling = readAgentToolCeiling(value);
    if (!ceiling) return value;
    for (const layer of ceiling.layers) layers.set(JSON.stringify(layer), layer);
  }
  return layers.size > 0 ? { version: 1, layers: [...layers.values()] } : undefined;
}

/** Whether every layer allows this skill. Limits that can't be read allow none. */
export function agentSkillAllowed(ceiling: unknown, skillId: string): boolean {
  if (ceiling === undefined) return true;
  return readAgentToolCeiling(ceiling)?.layers.every((layer) => layer.skills?.includes(skillId) ?? true) ?? false;
}

/** The narrowest use of GoatCitadel's shared memory across the layers. Limits that can't be read allow none. */
export function agentMemoryAccess(ceiling: unknown): { read: boolean; write: boolean } {
  if (ceiling === undefined) return { read: true, write: true };
  const layers = readAgentToolCeiling(ceiling)?.layers;
  return {
    read: layers?.every(({ memory }) => memory === undefined || memory === "read_only") ?? false,
    write: layers?.every((layer) => layer.memory === undefined) ?? false,
  };
}

/**
 * Whether the agent answering now may use its own notes. `agentId` must come from the admitted turn. Every layer has to
 * allow it, so a worker never reaches the notes of the agent that gave it the work.
 */
export function agentNoteAccess(ceiling: unknown, agentId: string | undefined): { read: boolean; write: boolean } {
  const layers = readAgentToolCeiling(ceiling)?.layers ?? [];
  const isOwn = ({ memory, memoryOwner }: AgentToolCeilingLayer) => memory === "own" && memoryOwner === agentId;
  if (!agentId || !layers.some(isOwn)) return { read: false, write: false };
  return {
    read: layers.every((layer) => isOwn(layer) || layer.memory === undefined || layer.memory === "read_only"),
    write: layers.every((layer) => isOwn(layer) || layer.memory === undefined),
  };
}

/** The lowest of each run limit across the layers. Limits that can't be read already deny every tool. */
export function agentRunLimits(ceiling: unknown): Partial<AgentRunLimits> {
  const layers = readAgentToolCeiling(ceiling)?.layers ?? [];
  const lowest = (key: keyof AgentRunLimits) => {
    const values = layers.flatMap(({ run }) => run?.[key] ?? []);
    return values.length > 0 ? { [key]: Math.min(...values) } : {};
  };
  return { ...lowest("costUsd"), ...lowest("minutes"), ...lowest("toolCalls") };
}

/** Copies the ceiling from the contexts that `rebuilt` replaces. Use it wherever a policy context is resolved again. */
export function carryAgentToolCeiling<T extends object>(
  rebuilt: T,
  ...sources: readonly (object | undefined)[]
): T & { agentCeiling?: AgentToolCeiling } {
  const agentCeiling = combineAgentToolCeilings(
    ...[rebuilt, ...sources].map((context) => (context as { agentCeiling?: unknown } | undefined)?.agentCeiling),
  );
  // An unreadable value keeps its place on purpose; the policy engine reads it again and denies.
  return agentCeiling === undefined ? rebuilt : { ...rebuilt, agentCeiling: agentCeiling as AgentToolCeiling };
}
