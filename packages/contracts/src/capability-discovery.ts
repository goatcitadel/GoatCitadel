/** Bounds for Chat's governed tool search and describe. Discovery output is never an execution grant. */
export const CAPABILITY_DISCOVERY_LIMITS = {
  /** One `query` plus up to seven `additionalQueries`. */
  queries: 8,
  queryLength: 512,
  defaultResults: 8,
  maxResults: 24,
  /** A batch of queries always has room for this many results each, so one step's tools cannot crowd out another's. */
  resultsPerBatchedQuery: 3,
  /** A search nominates at most this many of its top tool results for hydration. */
  nominationsPerSearch: 16,
  /** The union of every discovery run's nominations in one turn. */
  nominationsPerTurn: 24,
  /** Searches allowed in one Chat turn. Malformed ones never run and are not counted. */
  searchesPerTurn: 3,
  /** Describe calls allowed in one Chat turn. */
  describesPerTurn: 4,
  toolIdLength: 256,
} as const;

/** Accepts a bounded search. `limit` is the total result count, raised where needed to fit every query of a batch. */
export function parseCapabilitySearchArgs(
  args: Record<string, unknown>,
): { queries: string[]; limit: number } | undefined {
  const { query, additionalQueries = [], limit = CAPABILITY_DISCOVERY_LIMITS.defaultResults } = args;
  const { queries: maxQueries, queryLength, maxResults, resultsPerBatchedQuery } = CAPABILITY_DISCOVERY_LIMITS;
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
  const queries = [query.trim(), ...additionalQueries.map((value: string) => value.trim())];
  const batchMinimum = queries.length > 1 ? queries.length * resultsPerBatchedQuery : 0;
  return { queries, limit: Math.min(maxResults, Math.max(limit, batchMinimum)) };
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
