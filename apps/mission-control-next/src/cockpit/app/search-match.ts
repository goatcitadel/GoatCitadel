/** What a search result is found by. */
export interface SearchText {
  /** Two entries with one id are two names for one place; only the better match is shown. */
  id: string;
  label: string;
  /** Another name people use for the same place. It counts as the label does. */
  aliases?: string;
  /** Other words it is found by. */
  terms: string;
  /** A sentence about it. It is only matched as the whole typed phrase, never word by word. */
  phrase?: string;
}

/** Words that mean the same to someone searching. Only whole words count: "set" is not the start of "settings". */
const SYNONYMS: readonly (readonly string[])[] = [
  ["dark", "night"],
  ["change", "switch", "choose", "set"],
  ["allow", "approve", "permission", "approval"],
  ["ask", "asking", "prompt"],
  ["key", "token", "credential"],
  ["login", "signin"],
  ["voice", "speech", "microphone", "speak"],
];
/** Words that say little about what is wanted. They are only needed when nothing else is typed. */
const FILLER = new Set(
  "a an the my dont to of for in and without how where what can do is i turn on off enable disable".split(" "),
);

const LABEL_WORD = 4;
const LABEL_SYNONYM = 3;
const TERM_WORD = 2;
const TERM_SYNONYM = 1;
const EXACT_LABEL = 4;
const PHRASE_ONLY = 0.5;

const singular = (word: string) => (word.length > 3 && /[^s]s$/u.test(word) ? word.slice(0, -1) : word);

/** Punctuation separates words, so "text-to-speech" is found as plain words. "Back up" and "log in" are one word each. */
function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\b(?:(back|set) (up)|(log|sign) (in))\b/gu, "$1$2$3$4")
    .split(" ")
    .filter(Boolean);
}

/** The typed words, less a leading "settings" or "go to" that only says where to look. */
function queryWords(query: string): string[] {
  // "back u" is on its way to "back up", so it already counts as one word.
  const words = searchWords(query.replace(/\b(?:(back|set)\s+(u)|(log|sign)\s+(i))$/iu, "$1$2$3$4"));
  if (words.length > 1 && words[0] === "settings") return words.slice(1);
  return words.length > 2 && words[0] === "go" && words[1] === "to" ? words.slice(2) : words;
}

const startsAny = (words: readonly string[], typed: string) =>
  words.some((word) => word.startsWith(typed) || word.startsWith(singular(typed)));

function meansAny(words: readonly string[], typed: string): boolean {
  const group = SYNONYMS.find((entry) => entry.includes(singular(typed)));
  return Boolean(group) && words.some((word) => group!.includes(singular(word)));
}

function wordScore(label: readonly string[], terms: readonly string[], typed: string): number {
  if (startsAny(label, typed)) return LABEL_WORD;
  if (meansAny(label, typed)) return LABEL_SYNONYM;
  if (startsAny(terms, typed)) return TERM_WORD;
  return meansAny(terms, typed) ? TERM_SYNONYM : 0;
}

/** Every typed word has to match; 0 when one doesn't. */
function wordsScore(typed: readonly string[], label: readonly string[], terms: readonly string[]): number {
  const said = typed.filter((word) => !FILLER.has(word));
  const needed = said.length ? said : typed;
  const scores = needed.map((word) => wordScore(label, terms, word));
  if (!scores.length || scores.includes(0)) return 0;
  // A filler word is never required, but a name that has it too is the closer one.
  const extra = said.length ? typed.filter((word) => FILLER.has(word) && label.includes(word)).length : 0;
  return scores.reduce((total, score) => total + score, extra);
}

/** Whether every word of the query starts a word of the text, or means the same as one. */
export function matchesSearch(query: string, text: string): boolean {
  return wordsScore(queryWords(query), searchWords(text), []) > 0;
}

function searchScore(typed: readonly string[], entry: SearchText): number {
  const label = searchWords(entry.label);
  const aliases = searchWords(entry.aliases ?? "");
  const terms = searchWords(entry.terms);
  const score = wordsScore(typed, [...label, ...aliases], terms);
  const phrase = typed.join(" ");
  if (score) {
    const name = typed.map(singular).join(" ");
    const exact = [label, aliases].some((words) => words.map(singular).join(" ") === name);
    return score + (exact ? EXACT_LABEL : 0);
  }
  // Part of a word or of a sentence was always enough to find something; it still is, below everything else.
  const text = [...label, ...aliases, ...terms, ...searchWords(entry.phrase ?? "")].join(" ");
  return phrase && text.includes(phrase) ? PHRASE_ONLY : 0;
}

/**
 * The entries a query finds, best first. Entries that match equally well keep their order. Of two names for one place
 * that match equally well the later is shown, unless it only adds to the earlier: "lib" is Library, not Library › Files.
 */
export function rankSearch<Entry extends SearchText>(query: string, entries: readonly Entry[]): Entry[] {
  const typed = queryWords(query);
  const best = new Map<string, { entry: Entry; score: number }>();
  for (const entry of entries) {
    const score = searchScore(typed, entry);
    const held = best.get(entry.id);
    const better = !held || score > held.score || (score === held.score && !entry.label.startsWith(held.entry.label));
    if (score && better) best.set(entry.id, { entry, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).map(({ entry }) => entry);
}
