const ESCAPED = /\\([!-/:-@[-`{-~])/gu;
const LINK = /!?\[([^[\]\n]*)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*\)/gu;
/** What formats a text. Longer runs of stars or underscores don't. */
const MARK = /\*{4,}|_{4,}|\*\*?|__?|`+/gu;
/** Underscores at the ends of what a person looks for belong to its name. */
const MARK_IN_ITEM = /\*{4,}|\*\*?|`+/gu;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/** Turkish has an I with a dot and one without. Its lower case turns both into other letters than English does. */
const LOWER_CASES = [(text: string) => text.toLowerCase(), (text: string) => text.toLocaleLowerCase("tr")];

/**
 * What the answer leaves out, as the test words it. An item is there when the answer has it as it was typed, or
 * when both read the same once they are shown. Marks that belong to a name or a command, like _id or --force, count.
 */
export function findMissingMentions(answer: string, mustMention: readonly string[]): string[] {
  const plain = answer.replace(ESCAPED, "$1");
  const views = [answer, plain, withoutMarks(plain.replace(LINK, "$1"), MARK)].map(tidy).join("\n");
  const seen = LOWER_CASES.map((lower) => ({ lower, text: lower(views) }));
  return mustMention.filter((item) => {
    if (answer.includes(item.trim())) return false;
    const shown = withoutMarks(item.replace(ESCAPED, "$1"), MARK_IN_ITEM);
    // A lone dash, or nothing at all, would be found in almost every answer.
    const wanted = [item, shown].map(tidy).filter((text) => /[^ -]/u.test(text));
    return !seen.some(({ lower, text }) => wanted.some((words) => text.includes(lower(words))));
  });
}

/** The same characters for what looks the same. */
function tidy(text: string): string {
  return text
    .replace(/[\u2018-\u201b\u02bc\u2032]/gu, "'")
    .replace(/[\u201c-\u201f\u2033]/gu, '"')
    .normalize("NFKC")
    .replace(/\p{Cf}+/gu, "")
    .replace(/\p{Dash}+/gu, tidyDashes)
    .replace(/\s+/gu, " ")
    .trim();
}

/** Two hyphens start an option's name, and a long dash often stands for them. Every other dash is a hyphen. */
function tidyDashes(dashes: string, at: number, text: string): string {
  const startsName = /\p{L}/u.test(text.charAt(at + dashes.length)) && !WORD_CHARACTER.test(text.charAt(at - 1));
  return startsName && /..|[\u2013-\u2015]/u.test(dashes) ? "--" : "-";
}

/** Removes the marks that a formatted text doesn't show. They come in pairs: one that stands alone is text. */
function withoutMarks(text: string, marks: RegExp): string {
  const codeEnds = endsOfCode(text);
  const hidden = new Set<number>();
  const open = new Map<string, number>();
  let codeUntil = 0;
  for (const { 0: mark, index } of text.matchAll(marks)) {
    // Inside code a star is a star.
    if (index < codeUntil) continue;
    if (mark.startsWith("`")) {
      const end = codeEnds.get(index);
      if (end === undefined) continue;
      hidden.add(index).add(end);
      codeUntil = end + mark.length;
      continue;
    }
    const [before, after] = [text.charAt(index - 1), text.charAt(index + mark.length)];
    const start = open.get(mark);
    if (start !== undefined && formats(mark, before, after)) {
      hidden.add(start).add(index);
      open.delete(mark);
    } else if (formats(mark, after, before)) open.set(mark, index);
  }
  return text.replace(marks, (mark, index: number) => (hidden.has(index) ? "" : mark));
}

/** Where code that starts at a run of backticks ends: at the next run that is as long. */
function endsOfCode(text: string): Map<number, number> {
  const ends = new Map<number, number>();
  const latest = new Map<string, number>();
  for (const { 0: ticks, index } of text.matchAll(/`+/gu)) {
    const start = latest.get(ticks);
    if (start !== undefined) ends.set(start, index);
    latest.set(ticks, index);
  }
  return ends;
}

/** Whether a mark between these two characters can format what is inside. An underscore in a name can't. */
function formats(mark: string, inside: string, outside: string): boolean {
  if (mark.length > 2 || !/\S/u.test(inside)) return false;
  return !mark.startsWith("_") || !WORD_CHARACTER.test(outside);
}
