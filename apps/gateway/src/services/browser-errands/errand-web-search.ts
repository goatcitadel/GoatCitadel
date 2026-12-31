import type { AgentToolCeiling, ToolInvokeRequest, ToolInvokeResult } from "@goatcitadel/contracts";

/** One search result an errand can open. Title and snippet are page content, never instructions. */
export interface ErrandSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface ErrandWebSearchInput {
  query: string;
  sessionId: string;
  workspaceId?: string;
  signal: AbortSignal;
  /** The tool limits of the agent that started the errand. */
  agentCeiling?: AgentToolCeiling;
}

export interface ErrandWebSearchResponse {
  /** The backend that answered (for example "firecrawl"), when the search said. */
  engine?: string;
  results: ErrandSearchResult[];
  /** What the search says about its own results, for example that none of them clearly matches the query. */
  note?: string;
}

export type ErrandWebSearch = (input: ErrandWebSearchInput) => Promise<ErrandWebSearchResponse>;

export const ERRAND_WEB_SEARCH_MAX_RESULTS = 8;
const SNIPPET_MAX_CHARS = 240;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** Reads `browser.search`'s result: `{ engine, message, results: [{ title, url, snippet }] }`. Anything else yields nothing. */
export function readErrandSearchResults(result: Record<string, unknown> | undefined): ErrandWebSearchResponse {
  const raw = Array.isArray(result?.results) ? (result.results as unknown[]) : [];
  const results: ErrandSearchResult[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const url = text(record.url);
    if (!isWebUrl(url)) continue;
    results.push({
      title: text(record.title) || url,
      url,
      snippet: (text(record.snippet) || text(record.description)).slice(0, SNIPPET_MAX_CHARS),
    });
    if (results.length >= ERRAND_WEB_SEARCH_MAX_RESULTS) break;
  }
  const engine = text(result?.engine);
  const note = results.length > 0 ? text(result?.message) : "";
  return { ...(engine ? { engine } : {}), results, ...(note ? { note } : {}) };
}

/**
 * The errand's web search: the Gateway's own governed `browser.search` tool, so it uses the configured backend
 * (Firecrawl first, where it is set up) under the same tool policy, allowlist and audit as a search from Chat. A search
 * that policy blocks or holds for approval is reported as a failure; the errand then searches in its browser instead.
 */
export function createErrandWebSearch(
  invokeTool: (request: ToolInvokeRequest) => Promise<ToolInvokeResult>,
): ErrandWebSearch {
  return async ({ query, sessionId, workspaceId, signal, agentCeiling }) => {
    const invocation = await invokeTool({
      toolName: "browser.search",
      args: { query, maxResults: ERRAND_WEB_SEARCH_MAX_RESULTS },
      agentId: "assistant",
      sessionId,
      ...(workspaceId ? { workspaceId } : {}),
      signal,
      ...(agentCeiling === undefined ? {} : { policyContext: { agentCeiling } }),
      consentContext: { source: "agent", reason: "Browser errand research" },
    });
    if (invocation.outcome !== "executed") {
      throw new Error(
        invocation.outcome === "approval_required"
          ? "Web search needs an approval here."
          : "Web search is blocked by tool policy here.",
      );
    }
    return readErrandSearchResults(invocation.result);
  };
}
