/**
 * The Porter stemmer as SQLite's FTS5 `porter` tokenizer applies it, so a word found by the search can be found again in
 * the text. PostgreSQL's `english` dictionary uses a later version of the same algorithm.
 */
type Rule = readonly [suffix: string, replacement: string];

const STEP_2: readonly Rule[] = [
  ["ational", "ate"],
  ["tional", "tion"],
  ["enci", "ence"],
  ["anci", "ance"],
  ["izer", "ize"],
  ["logi", "log"],
  ["bli", "ble"],
  ["alli", "al"],
  ["entli", "ent"],
  ["eli", "e"],
  ["ousli", "ous"],
  ["ization", "ize"],
  ["ation", "ate"],
  ["ator", "ate"],
  ["alism", "al"],
  ["iveness", "ive"],
  ["fulness", "ful"],
  ["ousness", "ous"],
  ["aliti", "al"],
  ["iviti", "ive"],
  ["biliti", "ble"],
];
const STEP_3: readonly Rule[] = [
  ["icate", "ic"],
  ["ative", ""],
  ["alize", "al"],
  ["iciti", "ic"],
  ["ical", "ic"],
  ["ful", ""],
  ["ness", ""],
];
const STEP_4: readonly Rule[] = [
  "al ance ence er ic able ible ant ement ment ent ion ou ism ate iti ous ive ize".split(" "),
].flatMap((suffixes) => suffixes.map((suffix) => [suffix, ""] as const));

const MIN_LENGTH = 3;
const MAX_LENGTH = 64;

/** One letter per character: `v` for a vowel, `c` for a consonant. A `y` is a vowel after a consonant. */
function shape(word: string): string {
  let result = "";
  for (const letter of word) result += "aeiou".includes(letter) || (letter === "y" && result.endsWith("c")) ? "v" : "c";
  return result;
}

/** How many times a run of vowels is followed by a consonant: Porter's "measure". */
const measure = (stem: string): number => shape(stem).match(/vc/gu)?.length ?? 0;
const hasVowel = (stem: string): boolean => shape(stem).includes("v");
const endsShort = (stem: string): boolean => shape(stem).endsWith("cvc") && !/[wxy]$/u.test(stem);

function applyLongest(
  word: string,
  rules: readonly Rule[],
  accepts: (stem: string, suffix: string) => boolean,
): string {
  const rule = rules
    .filter(([suffix]) => word.length > suffix.length && word.endsWith(suffix))
    .reduce<
      Rule | undefined
    >((longest, next) => (longest && longest[0].length >= next[0].length ? longest : next), undefined);
  if (!rule) return word;
  const stem = word.slice(0, -rule[0].length);
  return accepts(stem, rule[0]) ? stem + rule[1] : word;
}

function dropPlural(word: string): string {
  if (/(?:ss|i)es$/u.test(word)) return word.slice(0, -2);
  return /[^s]s$/u.test(word) ? word.slice(0, -1) : word;
}

function dropPastOrGerund(word: string): string {
  if (word.endsWith("eed")) return measure(word.slice(0, -3)) > 0 ? word.slice(0, -1) : word;
  const stem = word.replace(/(?:ed|ing)$/u, "");
  if (stem === word || !hasVowel(stem)) return word;
  if (/(?:at|bl|iz)$/u.test(stem)) return `${stem}e`;
  if (/([^aeioulsz])\1$/u.test(stem)) return stem.slice(0, -1);
  return measure(stem) === 1 && endsShort(stem) ? `${stem}e` : stem;
}

function dropFinalE(word: string): string {
  if (!word.endsWith("e")) return word;
  const stem = word.slice(0, -1);
  return measure(stem) > 1 || (measure(stem) === 1 && !endsShort(stem)) ? stem : word;
}

/** `word` must already be in lower case. */
export function porterStem(word: string): string {
  if (word.length < MIN_LENGTH || word.length > MAX_LENGTH) return word;
  let stem = dropPastOrGerund(dropPlural(word));
  if (stem.endsWith("y") && hasVowel(stem.slice(0, -1))) stem = `${stem.slice(0, -1)}i`;
  stem = applyLongest(stem, STEP_2, (rest) => measure(rest) > 0);
  stem = applyLongest(stem, STEP_3, (rest) => measure(rest) > 0);
  stem = applyLongest(stem, STEP_4, (rest, suffix) => measure(rest) > 1 && (suffix !== "ion" || /[st]$/u.test(rest)));
  stem = dropFinalE(stem);
  return stem.endsWith("ll") && measure(stem.slice(0, -1)) > 1 ? stem.slice(0, -1) : stem;
}
