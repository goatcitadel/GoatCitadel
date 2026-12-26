import { ERRAND_INITIAL_STEPS, ERRAND_RESEARCH_MAX_STEPS, ERRAND_RESEARCH_STEP_BLOCK } from "./errand-constants.js";
import type { BrowserResearch } from "@goatcitadel/contracts";
import { ResearchNotebook } from "./errand-notebook.js";
import { searchEngineOf } from "./errand-search-engines.js";
import type { ErrandSearchResult, ErrandWebSearchResponse } from "./errand-web-search.js";

/** Merge independent queries by relevance, with stable ordering regardless of which finished first. */
export function rankSearchResults(goal: string, hits: ErrandWebSearchResponse[]): ErrandSearchResult[] {
  const words = goal
    .toLowerCase()
    .split(/\W+/)
    .filter((word) => word.length > 3);
  const score = (title: string) => words.filter((word) => title.toLowerCase().includes(word)).length;
  return hits.flatMap((h) => h.results).sort((a, b) => score(b.title) - score(a.title) || a.url.localeCompare(b.url));
}

// Run-local comparison only. Never display or persist these keys. Keep product IDs and variants,
// but ignore common tracking differences, fragment jumps and query ordering.
function sourceKey(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || searchEngineOf(raw)) return undefined;
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.*|gclid|fbclid|msclkid|srsltid|ref|ref_|tag)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.host.replace(/^www\./, "") + url.pathname.replace(/\/$/, "") + url.search;
  } catch {
    return undefined;
  }
}

export function startingBudget(goal: string): number {
  if (/\b(exhaustive|in.depth investigation|multi.stage)\b/i.test(goal)) return 120;
  if (/\b(comprehensive|market research|survey all)\b/i.test(goal)) return 90;
  if (/\b(compar\w+|cheapest|best|lowest|research)\b/i.test(goal)) return 60;
  if (/\bfind (?:an? |the )?(?:specific |single )?(?:product|listing|item)\b/i.test(goal)) return 30;
  if (/^(?:look up|check (?:whether|if)|what time)\b/i.test(goal)) return 15;
  return ERRAND_INITIAL_STEPS;
}

// Preserve quoted phrases, case-sensitive paths, operators and exclusions.
export function errandQueryKey(query: string): string {
  const trimmed = query.trim();
  return /^[\p{L}\d\s]+$/u.test(trimmed) && !/\b(?:AND|OR|NOT)\b/.test(trimmed)
    ? trimmed.toLowerCase().replace(/\s+/g, " ")
    : trimmed;
}

/** A listing is a lead once. Opening it for verification is separate progress, also just once. */
export class ErrandResearch {
  private readonly recent = new Map<string, { expires: number; response: ErrandWebSearchResponse }>();

  // Reuse only already-disclosed links within this run. The notebook still
  // checks novelty, and a search result never substitutes for page evidence.
  async search(
    query: string,
    signal: AbortSignal,
    invoke: (query: string, signal: AbortSignal) => Promise<ErrandWebSearchResponse>,
  ) {
    signal.throwIfAborted();
    const key = errandQueryKey(query);
    const cached = this.recent.get(key);
    if (cached && cached.expires > Date.now()) return cached.response;
    this.recent.delete(key);
    this.searches++;
    const response = await invoke(query, signal);
    if (response.results.length) {
      if (this.recent.size >= 16) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(key, { expires: Date.now() + 120_000, response });
    }
    return response;
  }

  private readonly seen = new Set<string>();
  private readonly opened = new Set<string>();
  private lastDiscovery = 0;
  private staleSearches = 0;
  readonly notebook = new ResearchNotebook();
  private lastEvidence = 0;
  private usedLeadExtension = false;
  private failedSearches = 0;
  private limit: number;
  searches = 0;
  reason?: string;
  constructor(goal: string, tuned: boolean) {
    this.limit = tuned ? startingBudget(goal) : ERRAND_INITIAL_STEPS;
  }
  snapshot(): BrowserResearch {
    return {
      version: 1,
      stepLimit: this.limit,
      pages: this.opened.size,
      searches: this.searches,
      findings: this.notebook.findings,
      best: this.notebook.best,
      reason: this.notebook.diagnostic(this.reason),
    };
  }
  hasLead(raw: string) {
    const key = sourceKey(raw);
    return !!key && this.leads.has(key);
  }
  private readonly leads = new Set<string>();
  evidence(step: number) {
    this.lastEvidence = step;
    this.reason = undefined;
    this.staleSearches = 0;
    this.failedSearches = 0;
  }
  failed() {
    if (++this.failedSearches >= 2) this.reason = "Search is unavailable. Checking sources in the browser.";
  }

  get pauseSearch(): boolean {
    return this.staleSearches >= 3 || this.failedSearches >= 2;
  }

  recordSearch(step: number, results: ErrandSearchResult[]): ErrandSearchResult[] {
    this.failedSearches = 0;
    let delivered = 0;
    const fresh = results.filter(({ url }) => {
      const key = sourceKey(url);
      if (!key || this.seen.has(key) || delivered >= 8) return false;
      delivered++;
      this.leads.add(key);
      this.seen.add(key);
      return true;
    });
    if (fresh.length) {
      if (this.staleSearches) this.reason = undefined;
      this.lastDiscovery = step;
      this.staleSearches = 0;
    } else {
      this.staleSearches += 1;
      this.reason = "Search results repeated. Checking other sources.";
    }
    return fresh;
  }

  recordPage(step: number, url: string, navigated = false): string | undefined {
    if (navigated && searchEngineOf(url)) {
      return "Open promising results. If you see the same links again, move on to a different source or answer.";
    }
    const key = sourceKey(url);
    if (!key) return undefined;
    if (this.opened.has(key)) {
      return navigated
        ? "Already visited this page. Check only a missing detail, then move to another source or give your answer."
        : undefined;
    }
    this.opened.add(key);
    if (this.staleSearches || this.failedSearches) this.reason = undefined;
    this.seen.add(key);
    this.lastDiscovery = step;
    this.failedSearches = 0;
    this.staleSearches = 0;
    return undefined;
  }

  /** Do not bank unused progress. Each new block needs fresh evidence in the preceding block. */
  checkpoint(steps: number): "continue" | "warn" | "stop" {
    const recent = this.limit - ERRAND_RESEARCH_STEP_BLOCK;
    const evidence = this.lastEvidence > recent;
    const canExtend =
      this.limit < ERRAND_RESEARCH_MAX_STEPS &&
      (evidence || (!this.usedLeadExtension && this.lastDiscovery > recent && !this.pauseSearch));
    if (steps >= this.limit) {
      if (!canExtend) return "stop";
      if (!evidence) this.usedLeadExtension = true;
      this.reason = evidence ? "Added 15 steps for new findings." : "Added 15 steps to check new sources.";
      this.limit = Math.min(ERRAND_RESEARCH_MAX_STEPS, this.limit + ERRAND_RESEARCH_STEP_BLOCK);
    }
    return !canExtend && steps === this.limit - 5 ? "warn" : "continue";
  }
}
