/**
 * Porter's English stemmer (M. F. Porter, "An algorithm for suffix stripping", 1980), so memory search finds "run"
 * when asked about "running". SQLite's `porter` tokenizer and PostgreSQL's `english` configuration also support
 * word-form matching in the memory library index. Their stemmers can produce different tokens.
 */
const CONSONANT = "[^aeiou]";
const VOWEL = "[aeiouy]";
const CONSONANTS = `${CONSONANT}[^aeiouy]*`;
const VOWELS = `${VOWEL}[aeiou]*`;

/** The word's measure (its count of vowel-consonant runs) is above 0, exactly 1, or above 1. */
const MEASURE_ABOVE_0 = new RegExp(`^(?:${CONSONANTS})?${VOWELS}${CONSONANTS}`, "u");
const MEASURE_IS_1 = new RegExp(`^(?:${CONSONANTS})?${VOWELS}${CONSONANTS}(?:${VOWELS})?$`, "u");
const MEASURE_ABOVE_1 = new RegExp(`^(?:${CONSONANTS})?${VOWELS}${CONSONANTS}${VOWELS}${CONSONANTS}`, "u");
const HAS_VOWEL = new RegExp(`^(?:${CONSONANTS})?${VOWEL}`, "u");
const DOUBLE_CONSONANT = /([^aeiouylsz])\1$/u;
/** Ends consonant-vowel-consonant, where the last is not w, x or y: the short stems that take a final e. */
const SHORT_ENDING = new RegExp(`^${CONSONANTS}${VOWEL}[^aeiouwxy]$`, "u");

const STEP_2: readonly (readonly [string, string])[] = [
  ["ational", "ate"],
  ["tional", "tion"],
  ["enci", "ence"],
  ["anci", "ance"],
  ["izer", "ize"],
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
  ["logi", "log"],
];
const STEP_3: readonly (readonly [string, string])[] = [
  ["icate", "ic"],
  ["ative", ""],
  ["alize", "al"],
  ["iciti", "ic"],
  ["ical", "ic"],
  ["ful", ""],
  ["ness", ""],
];
const STEP_4 = /^(.+?)(?:al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize|(?<=[st])ion)$/u;

/** The stem of a lowercase English word; anything else (other alphabets, digits, accents, one or two letters) is returned as it is. */
export function stemEnglishWord(word: string): string {
  if (!/^[a-z]{3,}$/u.test(word)) return word;
  // A leading y is a consonant; upper case keeps the vowel patterns away from it.
  const start = word.startsWith("y") ? `Y${word.slice(1)}` : word;
  const inflected = stemInflection(stemPlural(start));
  const base = replaceSuffix(replaceSuffix(inflected, STEP_2), STEP_3);
  return dropFinalE(dropDerivation(base)).toLowerCase();
}

function stemPlural(word: string): string {
  if (/(?:ss|i)es$/u.test(word)) return word.slice(0, -2);
  return /[^s]s$/u.test(word) ? word.slice(0, -1) : word;
}

function stemInflection(word: string): string {
  return finalYToI(stemPastOrGerund(word));
}

function stemPastOrGerund(word: string): string {
  if (word.endsWith("eed")) return MEASURE_ABOVE_0.test(word.slice(0, -3)) ? word.slice(0, -1) : word;
  const stem = /^(.+?)(?:ed|ing)$/u.exec(word)?.[1];
  if (stem === undefined || !HAS_VOWEL.test(stem)) return word;
  if (/(?:at|bl|iz)$/u.test(stem)) return `${stem}e`;
  if (DOUBLE_CONSONANT.test(stem)) return stem.slice(0, -1);
  return SHORT_ENDING.test(stem) ? `${stem}e` : stem;
}

function finalYToI(word: string): string {
  return word.endsWith("y") && HAS_VOWEL.test(word.slice(0, -1)) ? `${word.slice(0, -1)}i` : word;
}

/** Replaces the longest listed suffix when what is left still has a measure above 0. */
function replaceSuffix(word: string, rules: readonly (readonly [string, string])[]): string {
  const rule = rules
    .filter(([suffix]) => word.endsWith(suffix))
    .reduce<
      readonly [string, string] | undefined
    >((longest, next) => (longest && longest[0].length >= next[0].length ? longest : next), undefined);
  if (!rule) return word;
  const stem = word.slice(0, -rule[0].length);
  return MEASURE_ABOVE_0.test(stem) ? stem + rule[1] : word;
}

function dropDerivation(word: string): string {
  const stem = STEP_4.exec(word)?.[1];
  return stem !== undefined && MEASURE_ABOVE_1.test(stem) ? stem : word;
}

function dropFinalE(word: string): string {
  const stem = word.slice(0, -1);
  const withoutE =
    word.endsWith("e") && (MEASURE_ABOVE_1.test(stem) || (MEASURE_IS_1.test(stem) && !SHORT_ENDING.test(stem)))
      ? stem
      : word;
  return withoutE.endsWith("ll") && MEASURE_ABOVE_1.test(withoutE) ? withoutE.slice(0, -1) : withoutE;
}
