import { CAPABILITY_DISCOVERY_LIMITS, type CapabilityCatalogEntry } from "@goatcitadel/contracts";

/** The parameter text a registered tool contributes to ranking. */
export interface RankableToolSchema {
  toolName: string;
  argSchema?: Record<string, unknown>;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const NAME_WEIGHT = 3;
const MAX_ENTRIES = 2000;
const MAX_TERMS_PER_QUERY = 32;
const FIELD_CHARS = { name: 1024, summary: 2048, parameters: 2048 } as const;

/** Lowercased words; dotted, underscored and camelCase names split into their parts. */
function tokenize(text: string): string[] {
  return (
    text
      .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function parameterText(argSchema: Record<string, unknown> | undefined): string {
  const properties = argSchema?.properties;
  if (!properties || typeof properties !== "object") return "";
  return Object.entries(properties as Record<string, unknown>)
    .map(([name, schema]) => {
      const description =
        schema && typeof schema === "object" && typeof (schema as { description?: unknown }).description === "string"
          ? (schema as { description: string }).description
          : "";
      return `${name} ${description}`;
    })
    .join(" ")
    .slice(0, FIELD_CHARS.parameters);
}

interface IndexedEntry {
  entry: CapabilityCatalogEntry;
  termFrequency: Map<string, number>;
  length: number;
}

function indexEntry(entry: CapabilityCatalogEntry, schema: RankableToolSchema | undefined): IndexedEntry {
  const termFrequency = new Map<string, number>();
  let length = 0;
  const add = (text: string, weight: number) => {
    for (const term of tokenize(text)) {
      termFrequency.set(term, (termFrequency.get(term) ?? 0) + weight);
      length += weight;
    }
  };
  add(`${entry.title} ${entry.toolName ?? ""} ${entry.skillId ?? ""}`.slice(0, FIELD_CHARS.name), NAME_WEIGHT);
  add(entry.summary.slice(0, FIELD_CHARS.summary), 1);
  add(parameterText(schema?.argSchema), 1);
  return { entry, termFrequency, length };
}

function assertBoundedQueries(queries: readonly string[], limit: number | undefined): void {
  const { queries: maxQueries, queryLength, maxResults } = CAPABILITY_DISCOVERY_LIMITS;
  if (
    queries.length < 1 ||
    queries.length > maxQueries ||
    queries.some((query) => !query.trim() || query.length > queryLength) ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > maxResults))
  ) {
    throw new Error(
      `Capability discovery requires 1 to ${maxQueries} bounded queries and a limit from 1 to ${maxResults}.`,
    );
  }
}

/** Every list's first entry, then every list's second, and so on; an entry on several lists appears once. */
export function interleaveRankings(
  rankings: ReadonlyArray<readonly CapabilityCatalogEntry[]>,
): CapabilityCatalogEntry[] {
  const longest = Math.max(0, ...rankings.map((ranking) => ranking.length));
  const rounds = Array.from({ length: longest }, (_, rank) => rankings.flatMap((ranking) => ranking[rank] ?? []));
  return [...new Set(rounds.flat())];
}

/**
 * One ranking per query: BM25 (k1 1.2, b 0.75) over each callable tool or skill's name (weighted 3), summary and
 * parameter names and descriptions. Scores of different queries are never compared, so a query with many strong
 * matches cannot crowd out another. Ranking is metadata only: scores are never permissions, and callers still filter
 * by the turn's policy.
 */
export function rankCallableCapabilities(input: {
  queries: readonly string[];
  callableCatalog: readonly CapabilityCatalogEntry[];
  toolCatalog?: readonly RankableToolSchema[];
}): CapabilityCatalogEntry[][] {
  assertBoundedQueries(input.queries, undefined);
  const schemas = new Map((input.toolCatalog ?? []).map((tool) => [tool.toolName, tool]));
  const documents = input.callableCatalog
    .filter((entry) => entry.callable && (entry.kind === "tool" || entry.kind === "skill"))
    .slice(0, MAX_ENTRIES)
    .map((entry) => indexEntry(entry, entry.toolName ? schemas.get(entry.toolName) : undefined));
  if (documents.length === 0) return input.queries.map(() => []);
  const averageLength = documents.reduce((total, document) => total + document.length, 0) / documents.length || 1;
  const documentFrequency = new Map<string, number>();
  for (const document of documents) {
    for (const term of document.termFrequency.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }
  const idf = (term: string): number => {
    const frequency = documentFrequency.get(term) ?? 0;
    return Math.log(1 + (documents.length - frequency + 0.5) / (frequency + 0.5));
  };
  const queryTerms = input.queries.map((query) => [...new Set(tokenize(query))].slice(0, MAX_TERMS_PER_QUERY));
  const scoreFor = (document: IndexedEntry, terms: readonly string[]): number =>
    terms.reduce((score, term) => {
      const frequency = document.termFrequency.get(term);
      if (!frequency) return score;
      const norm = BM25_K1 * (1 - BM25_B + (BM25_B * document.length) / averageLength);
      return score + (idf(term) * frequency * (BM25_K1 + 1)) / (frequency + norm);
    }, 0);
  return queryTerms.map((terms) =>
    documents
      .map((document) => ({ entry: document.entry, score: scoreFor(document, terms) }))
      .filter(({ score }) => score > 0)
      .sort(
        (left, right) => right.score - left.score || left.entry.capabilityId.localeCompare(right.entry.capabilityId),
      )
      .map(({ entry }) => entry),
  );
}

/** Tells the model how to reach a listed tool that this search did not make callable. */
export const CAPABILITY_DISCOVERY_LOAD_HINT =
  "Tools marked loaded: false are listed but not callable on your next step. To use one, call capabilities.describe with its toolName.";

/** Replaces the load hint once the turn holds as many looked-up tools as it can offer. */
export const CAPABILITY_DISCOVERY_FULL_HINT =
  "Tools marked loaded: false are not callable: this turn already holds the most looked-up tools it can offer. Use the loaded tools, or explain which step remains.";

/**
 * The model-facing discovery result: bounded metadata only, never source paths or declared tools.
 * Tool entries carry `loaded`: whether this result nominates them for the next model call, using the same
 * rule as discoveredToolNamesFromResult. A listed tool the model cannot call must never look callable.
 */
export function projectCapabilityDiscoveryResult(entries: readonly CapabilityCatalogEntry[]): Record<string, unknown> {
  const loaded = new Set(discoveredToolNamesFromResult({ discoveryOnly: true, capabilities: entries }));
  const capabilities = entries.map((entry) => ({
    kind: entry.kind,
    capabilityId: entry.capabilityId,
    title: entry.title.slice(0, 256),
    summary: entry.summary.slice(0, 512),
    ...(entry.toolName ? { toolName: entry.toolName, loaded: loaded.has(entry.toolName) } : {}),
    ...(entry.skillId ? { skillId: entry.skillId } : {}),
  }));
  const unloaded = capabilities.some((entry) => "loaded" in entry && entry.loaded === false);
  return { discoveryOnly: true, capabilities, ...(unloaded ? { loadHint: CAPABILITY_DISCOVERY_LOAD_HINT } : {}) };
}

/** Ranked, unfiltered search. The Chat discovery service filters the ranked list by the turn's policy first. */
export function searchCallableCapabilities(input: {
  queries: readonly string[];
  limit?: number;
  callableCatalog: readonly CapabilityCatalogEntry[];
  toolCatalog?: readonly RankableToolSchema[];
}): Record<string, unknown> {
  assertBoundedQueries(input.queries, input.limit);
  return projectCapabilityDiscoveryResult(
    interleaveRankings(rankCallableCapabilities(input)).slice(
      0,
      input.limit ?? CAPABILITY_DISCOVERY_LIMITS.defaultResults,
    ),
  );
}

/** The one answer for a tool this turn cannot use, whether it is denied, unknown, switched off or outside the turn. */
export function capabilityNotAvailableMessage(toolId: string): string {
  return `No tool named ${JSON.stringify(toolId)} is available in this turn. Use capabilities.search to find one that is.`;
}

/**
 * Drops tool entries the turn cannot expose from a discovery result; skills and other fields pass through. When the
 * turn is full, `offered` names the tools it will offer, and no other entry may be marked loaded.
 */
export function limitDiscoveryResultToTools(
  result: unknown,
  exposable: ReadonlySet<string>,
  offered?: ReadonlySet<string>,
): unknown {
  if (!result || typeof result !== "object" || !("capabilities" in result) || !Array.isArray(result.capabilities)) {
    return result;
  }
  const capabilities = result.capabilities.filter(
    (entry: unknown) =>
      !entry ||
      typeof entry !== "object" ||
      !("kind" in entry) ||
      entry.kind !== "tool" ||
      ("toolName" in entry && typeof entry.toolName === "string" && exposable.has(entry.toolName)),
  );
  if (!offered) return { ...result, capabilities };
  const isLeftOut = (entry: { kind?: unknown; toolName?: unknown } | null) =>
    entry?.kind === "tool" && typeof entry.toolName === "string" && !offered.has(entry.toolName);
  return {
    ...result,
    capabilities: capabilities.map((entry) => (isLeftOut(entry) ? { ...entry, loaded: false } : entry)),
    ...(capabilities.some(isLeftOut) ? { loadHint: CAPABILITY_DISCOVERY_FULL_HINT } : {}),
  };
}

/** Result content nominates tools only; the runner must rebuild from its current policy-filtered catalog. */
export function discoveredToolNamesFromResult(result: unknown): string[] {
  if (
    !result ||
    typeof result !== "object" ||
    !("discoveryOnly" in result) ||
    result.discoveryOnly !== true ||
    !("capabilities" in result) ||
    !Array.isArray(result.capabilities)
  )
    return [];
  // Filter to tool entries first, then cap: skills ranked above tools must not crowd the tools out.
  return [
    ...new Set(
      result.capabilities.flatMap((entry: unknown) => {
        if (
          !entry ||
          typeof entry !== "object" ||
          !("kind" in entry) ||
          entry.kind !== "tool" ||
          !("toolName" in entry) ||
          typeof entry.toolName !== "string" ||
          entry.toolName.length > CAPABILITY_DISCOVERY_LIMITS.toolIdLength
        )
          return [];
        return [entry.toolName];
      }),
    ),
  ].slice(0, CAPABILITY_DISCOVERY_LIMITS.nominationsPerSearch);
}
