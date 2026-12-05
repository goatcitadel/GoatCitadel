/** Bounds for Chat's governed tool search and describe. Discovery output is never an execution grant. */
export const CAPABILITY_DISCOVERY_LIMITS = {
  /** One `query` plus up to four `additionalQueries`. */
  queries: 5,
  queryLength: 512,
  defaultResults: 8,
  maxResults: 20,
  /** A search nominates at most this many of its top tool results for hydration. */
  nominationsPerSearch: 5,
  /** The union of every discovery run's nominations in one turn. */
  nominationsPerTurn: 8,
  /** Describe calls allowed in one Chat turn. */
  describesPerTurn: 4,
  toolIdLength: 256,
} as const;

export function parseCapabilitySearchArgs(
  args: Record<string, unknown>,
): { queries: string[]; limit: number } | undefined {
  const { query, additionalQueries = [], limit = CAPABILITY_DISCOVERY_LIMITS.defaultResults } = args;
  const { queries: maxQueries, queryLength, maxResults } = CAPABILITY_DISCOVERY_LIMITS;
  const isQuery = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0 && value.length <= queryLength;
  if (
    Object.keys(args).some((key) => key !== "query" && key !== "additionalQueries" && key !== "limit") ||
    !isQuery(query) ||
    !Array.isArray(additionalQueries) ||
    additionalQueries.length > maxQueries - 1 ||
    !additionalQueries.every(isQuery) ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxResults
  ) {
    return undefined;
  }
  return { queries: [query.trim(), ...additionalQueries.map((value: string) => value.trim())], limit };
}

export function parseCapabilityDescribeArgs(args: Record<string, unknown>): { toolId: string } | undefined {
  const { toolId } = args;
  if (
    Object.keys(args).some((key) => key !== "toolId") ||
    typeof toolId !== "string" ||
    !toolId.trim() ||
    toolId.length > CAPABILITY_DISCOVERY_LIMITS.toolIdLength
  ) {
    return undefined;
  }
  return { toolId: toolId.trim() };
}
