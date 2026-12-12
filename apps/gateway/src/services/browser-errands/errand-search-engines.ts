/**
 * Web search inside a browser errand. Google Search walls automated browsers with an "unusual traffic" page almost
 * every time, so errands search with DuckDuckGo's HTML page and fall back to Bing; a search page that shows a bot check
 * moves the errand to the next engine instead of waiting on the operator.
 */
export type ErrandSearchEngine = "google" | "duckduckgo" | "bing";

/** Engines the errand may switch to, in order. Google is never offered. */
const FALLBACK_ENGINES: ReadonlyArray<Exclude<ErrandSearchEngine, "google">> = ["duckduckgo", "bing"];

const ENGINE_LABEL: Record<ErrandSearchEngine, string> = {
  google: "Google Search",
  duckduckgo: "DuckDuckGo",
  bing: "Bing",
};

function parse(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** DuckDuckGo's HTML and lite results pages; a longer path that only starts the same (`/literature`) is not one. */
const DUCKDUCKGO_RESULTS_PATHS: ReadonlySet<string> = new Set(["/html", "/html/", "/lite", "/lite/"]);

/** google.com, www.google.co.uk and the like; not googleapis.com or a Google product subdomain. */
function isGoogleHost(host: string): boolean {
  return /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host);
}

/** The search engine whose results or bot-check page this is, if any. */
export function searchEngineOf(url: string): ErrandSearchEngine | undefined {
  const parsed = parse(url);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (isGoogleHost(host) && (parsed.pathname === "/search" || parsed.pathname.startsWith("/sorry"))) return "google";
  if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) {
    // Results pages only: the HTML and lite pages, or the main page with a search. Other pages (about, settings) are not.
    const results =
      DUCKDUCKGO_RESULTS_PATHS.has(parsed.pathname) || (parsed.pathname === "/" && parsed.searchParams.has("q"));
    return results ? "duckduckgo" : undefined;
  }
  if ((host === "bing.com" || host === "www.bing.com") && ["/search", "/search/"].includes(parsed.pathname)) {
    return "bing";
  }
  return undefined;
}

/** A Google Search results or "unusual traffic" page: the errand opens another engine instead. */
export function isGoogleSearchUrl(url: string): boolean {
  return searchEngineOf(url) === "google";
}

/** The search words in a results page address; Google's bot-check page carries the original search in `continue`. */
export function searchQueryOf(url: string): string {
  const parsed = parse(url);
  if (!parsed) return "";
  const query = parsed.searchParams.get("q")?.trim();
  if (query) return query;
  const next = parsed.searchParams.get("continue");
  return next ? searchQueryOf(next) : "";
}

function searchUrl(engine: Exclude<ErrandSearchEngine, "google">, query: string): string {
  const encoded = encodeURIComponent(query);
  return engine === "duckduckgo"
    ? `https://html.duckduckgo.com/html/?q=${encoded}`
    : `https://www.bing.com/search?q=${encoded}`;
}

/** The first engine not yet tried, with the same search; undefined once every engine has been tried. */
export function nextSearchEngine(
  tried: ReadonlySet<ErrandSearchEngine>,
  query: string,
): { engine: Exclude<ErrandSearchEngine, "google">; label: string; url: string } | undefined {
  const engine = FALLBACK_ENGINES.find((candidate) => !tried.has(candidate));
  if (!engine) return undefined;
  return { engine, label: ENGINE_LABEL[engine], url: searchUrl(engine, query) };
}

export function searchEngineLabel(engine: ErrandSearchEngine): string {
  return ENGINE_LABEL[engine];
}
