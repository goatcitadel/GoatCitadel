export interface BrowserSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface RankedBrowserSearchHits {
  /** Every hit it was given: clear matches first, then the rest, each group in the engine's own order. */
  results: BrowserSearchHit[];
  /** How many of `results`, from the start, clearly match the query. */
  matches: number;
  /** Goes with results of which none clearly matches, so nobody reads the closest ones as answers. */
  note?: string;
}

/** Words that shape a question without saying what it is about. */
const COMMON_WORDS = new Set(
  (
    "about an and any are as at be by can could did do does for from had has have how in into is it its me my near not " +
    "of on or our should than that the their there these they this to under was we were what when where which who why " +
    "will with without would you your"
  ).split(" "),
);
/** These scripts put no spaces between words, so comparing word by word would say nothing. */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** A long question needs no more than this many of its words to count as matched. */
const MOST_WORDS_NEEDED = 4;

const words = (text: string): string[] =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{M}\d]+/gu) ?? [];

const hostOf = (url: string): string => URL.parse(url)?.hostname.replace(/\.$/, "") ?? "";

function decodePath(url: string): string {
  const path = URL.parse(url)?.pathname ?? "";
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function readQuery(query: string): { sites: string[]; terms: string[] } {
  const sites = new Set<string>();
  const rest = query.replace(/(?<!\S)-(?:"[^"]*"|\S+)/gu, " ").replace(/(?<!\S)site:(\S+)/giu, (_, site: string) => {
    const host = hostOf(`https://${site.replace(/^(?:\*?\.)+/, "")}`);
    if (host) sites.add(host);
    return " ";
  });
  const terms = UNSPACED_SCRIPT.test(rest)
    ? []
    : words(rest).filter((word) => word.length > 1 && !COMMON_WORDS.has(word));
  return { sites: [...sites], terms: [...new Set(terms)] };
}

/**
 * Sorts search hits into those that clearly match the query and the rest. A clear match has at least half of the
 * query's own words in its title, address or snippet, or is on a site that `site:` names. This only orders hits and
 * says how sure it is: a word comparison is too weak to throw a result away.
 */
export function rankBrowserSearchHits(query: string, hits: readonly BrowserSearchHit[]): RankedBrowserSearchHits {
  const { sites, terms } = readQuery(query);
  const needed = Math.min(MOST_WORDS_NEEDED, Math.ceil(terms.length / 2));
  const isMatch = (hit: BrowserSearchHit): boolean => {
    const host = hostOf(hit.url);
    if (sites.length > 0) return sites.some((site) => host === site || host.endsWith(`.${site}`));
    // The address after "?" and a copy of the address in the text often repeat the query on an unrelated page.
    const text = `${hit.title} ${hit.snippet}`.replaceAll(hit.url, " ");
    const found = words(`${text} ${host} ${decodePath(hit.url)}`);
    const matched = terms.filter((term) => {
      const stem = term.length > 4 ? term.replace(/e?s$/, "") : term;
      return found.some((word) => word.startsWith(stem)) || (term.length >= 4 && host.includes(term));
    });
    return matched.length >= needed;
  };
  const matching = hits.filter(isMatch);
  const results = [...matching, ...hits.filter((hit) => !matching.includes(hit))];
  if (matching.length > 0 || results.length === 0) return { results, matches: matching.length };
  const problem =
    sites.length > 0
      ? `None of these results is on ${sites.join(" or ")}.`
      : "None of these results clearly matches the search words.";
  return { results, matches: 0, note: `${problem} They are the closest ones found and may be off topic.` };
}
