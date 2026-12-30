import { z } from "zod";

/** One agent's (or one test level's) tool limits. Patterns use the tool policy's `*` wildcard. */
export interface AgentToolCeilingLayer {
  /** Who set it, for example `agent:qa@5` or `test:read_only`. */
  source: string;
  /** Only these tools. Absent inherits everything; an empty list means no tools. */
  allow?: string[];
  deny?: string[];
  /** The operator is asked every time; no grant or mode clears it. */
  alwaysAsk?: string[];
}

/**
 * Server-written tool limits. A tool must pass every layer, so adding a layer can only narrow access. It never allows
 * a tool on its own: normal policy, Wards, grants and approvals still apply.
 */
export interface AgentToolCeiling {
  version: 1;
  layers: AgentToolCeilingLayer[];
}

/** The policy engine matches no pattern longer than this, so a longer deny would silently do nothing. */
const MAX_PATTERN_LENGTH = 512;
const patternsSchema = z.array(z.string().max(MAX_PATTERN_LENGTH).regex(/\S/)).max(2_000);
const ceilingSchema = z.strictObject({
  version: z.literal(1),
  layers: z
    .array(
      z.strictObject({
        source: z.string().trim().min(1).max(256),
        allow: patternsSchema.optional(),
        deny: patternsSchema.optional(),
        alwaysAsk: patternsSchema.optional(),
      }),
    )
    // No upper bound: each delegation level can add a layer, and only the Gateway writes them.
    .min(1),
});

/** The ceiling, or undefined when the value can't be read. A caller holding a present value must then deny. */
export function readAgentToolCeiling(value: unknown): AgentToolCeiling | undefined {
  const parsed = ceilingSchema.safeParse(value);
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
