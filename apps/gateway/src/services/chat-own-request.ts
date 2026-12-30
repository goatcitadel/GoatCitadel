/** A message shorter than this holds no document worth telling apart from the request. */
const MIN_PASTED_CHARS = 1_500;
/** How much of either end of a long message is read as the user's own words. */
const REQUEST_CHARS = 1_500;
/** A message with this many headings is laid out as a document. */
const MIN_DOCUMENT_HEADINGS = 3;

const MATERIAL =
  "(?:document|text|article|transcript|email|file|page|notes|report|contract|spec|guide|rules|log|thread|chapter)";
const POINTS_BACK = new RegExp(
  `\\b${MATERIAL}\\s+above\\b|\\babove\\s+${MATERIAL}\\b|\\b(?:using|from|based\\s+on|according\\s+to)\\s+(?:only\\s+)?(?:this|that|the)\\s+(?:pasted\\s+)?${MATERIAL}\\b`,
  "iu",
);
const POINTS_AHEAD = new RegExp(`\\b${MATERIAL}\\s+below\\b|\\b(?:below|following)\\s+${MATERIAL}\\b`, "iu");
/** An opening that asks for work itself, so later words about "the spec above" point at the request. */
const OPENS_WITH_WORK =
  /^(?:please\s+|(?:can|could|would)\s+you\s+|i\s+(?:need|want)\s+you\s+to\s+)?(?:build|create|implement|write|generate|fix|debug|repair|modify|patch|add|make|refactor)\b/iu;
/** The same next to words that only point at the document, where checking and running count as work too. */
const OPENS_WITH_TASK = new RegExp(
  `${OPENS_WITH_WORK.source}|^(?:please\\s+)?(?:run|execute|review|audit|validate|test\\s+(?:the|that|this|it|all|every|each))\\b`,
  "iu",
);
/** A question about the document. The work it lists is then its own. */
const ASKS_ABOUT_DOCUMENT =
  /\?\s*$|^(?:please\s+|(?:can|could|would)\s+you\s+)?(?:summari[sz]e|explain|describe|translate|quote|list|compare|extract|answer|tell|what|which|who|how|why|when|where|does|is|are)\b/iu;
/** A request put as a question, which only says to go by the document. */
const ASKS_TO_USE_DOCUMENT =
  /^(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:use|follow|apply|do|match|respect|stick\s+to|go\s+by|work\s+from)\b/iu;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/u;

/**
 * The user's own words in a message that may also carry a pasted document. What a document talks about is not what the
 * user asks for: a pasted project guide names tests, fixes and files on every page.
 *
 * Words that point at the document ("the document above", "the spec below") say which end the request is at. Without
 * them, a message laid out as a document is read by its two ends only when one end asks about the document or the last
 * paragraph asks for work after it, since a user can put headings in a long request too. Any other long message is all
 * the user's.
 */
export function readOwnRequest(content: string): string {
  const text = content.replace(/\r\n?/gu, "\n").trim();
  if (text.length < MIN_PASTED_CHARS) return content;
  const paragraphs = text.split(/\n\s*\n/u).map((paragraph) => paragraph.trim());
  const opening = paragraphs.find((paragraph) => !isHeading(paragraph)) ?? "";
  const openingExcerpt = opening.slice(0, REQUEST_CHARS);

  const opensWithWork = OPENS_WITH_WORK.test(openingExcerpt);
  const opensWithQuestion = !opensWithWork && asksAboutDocument(openingExcerpt);
  // The end of a document can point back too, so a first question about the document below comes before that.
  if (opensWithQuestion && POINTS_AHEAD.test(openingExcerpt)) return opening;
  const leading = POINTS_AHEAD.test(openingExcerpt) ? readRequestBeforeDocument(paragraphs, opening) : undefined;
  // So does a first request that already says what to do.
  if (leading !== undefined && (leading !== opening || holdsTask(opening))) return leading;

  const closingLines = text.slice(-REQUEST_CHARS).split("\n");
  const pointer = closingLines.reduce(
    (last, line, index) => (!isListItem(line) && POINTS_BACK.test(line) ? index : last),
    -1,
  );
  if (pointer >= 0 && !opensWithWork) {
    return closingLines.slice(findRequestStart(closingLines, pointer)).join("\n").trim();
  }
  if (leading !== undefined) return leading;
  if ((text.match(/^#{1,6}\s/gmu)?.length ?? 0) < MIN_DOCUMENT_HEADINGS) return content;
  const closing = (paragraphs.at(-1) ?? "").slice(-REQUEST_CHARS);
  if (!opensWithQuestion && !asksAboutDocument(closing) && !asksForWorkAfterDocument(text, paragraphs)) return content;
  return `${openingExcerpt}\n\n${closing}`;
}

/** "Use the spec below." can come before the task it belongs to. Takes the paragraphs after it that ask for work. */
function readRequestBeforeDocument(paragraphs: readonly string[], opening: string): string {
  const first = paragraphs.findIndex((paragraph) => !isHeading(paragraph));
  const rest = paragraphs.slice(first + 1);
  const end = asksAboutDocument(opening) ? 0 : rest.findIndex((paragraph) => !asksForWork(paragraph));
  return [opening, ...rest.slice(0, end < 0 ? rest.length : end)]
    .join("\n\n")
    .slice(0, Math.max(REQUEST_CHARS, opening.length));
}

/** Whether a paragraph is a task, or a list in which every item is one. */
function asksForWork(paragraph: string): boolean {
  if (!isListItem(paragraph)) return OPENS_WITH_TASK.test(paragraph);
  return paragraph
    .split("\n")
    .filter(isListItem)
    .every((item) => OPENS_WITH_TASK.test(item.replace(LIST_MARKER, "")));
}

/** Whether any sentence is a task, as in "Use the spec below. Fix parser.ts." */
function holdsTask(paragraph: string): boolean {
  return paragraph.split(/(?<=[.!?:])\s+/u).some((sentence) => OPENS_WITH_TASK.test(sentence));
}

/**
 * "Use the spec above." can follow the task it belongs to. Takes the rest of its paragraph, then the paragraphs and
 * lists before it for as long as they ask for work. A heading ends the search, since the document owns what is under it.
 */
function findRequestStart(lines: readonly string[], pointer: number): number {
  let start = findParagraphStart(lines, pointer);
  // What stands before a question about the document belongs to the document.
  if (asksAboutDocument(lines.slice(start, pointer + 1).join(" "))) return start;
  for (;;) {
    const end = findTextLineBefore(lines, start);
    if (end < 0) return start;
    let previous: number | undefined;
    if (isListItem(lines[end]!)) {
      previous = findTaskListStart(lines, end);
    } else if (isProse(lines[end]!) && end < start - 1) {
      const paragraph = findParagraphStart(lines, end);
      previous = OPENS_WITH_TASK.test(lines[paragraph]!.trim()) ? paragraph : undefined;
    }
    if (previous === undefined) return start;
    start = previous;
  }
}

/**
 * Where a list of tasks starts, with the words that introduce it. A document can end in a list too, so every item has
 * to ask for work, and a list that a heading or the document's own words introduce is not the user's.
 */
function findTaskListStart(lines: readonly string[], end: number): number | undefined {
  let first = end;
  for (let line = end; line >= 0 && isListItem(lines[line]!); line = findTextLineBefore(lines, line)) {
    if (!OPENS_WITH_TASK.test(lines[line]!.replace(LIST_MARKER, ""))) return undefined;
    first = line;
    // Numbering that starts over after a blank line is a new list.
    if (/^\s*1[.)]/u.test(lines[line]!) && line > 0 && !lines[line - 1]!.trim()) break;
  }
  const before = findTextLineBefore(lines, first);
  if (before < 0 || isListItem(lines[before]!)) return first;
  if (isHeading(lines[before]!)) return undefined;
  const leadIn = findParagraphStart(lines, before);
  if (OPENS_WITH_TASK.test(lines[leadIn]!.trim())) return leadIn;
  const introduces = before === first - 1 || lines[before]!.trimEnd().endsWith(":");
  return introduces ? undefined : first;
}

/** A last paragraph right under a heading is a section of what comes before it, not words added after a document. */
function asksForWorkAfterDocument(text: string, paragraphs: readonly string[]): boolean {
  return (
    isHeading(text.split("\n", 1)[0]!) &&
    !isHeading(paragraphs.at(-2) ?? "") &&
    OPENS_WITH_TASK.test(paragraphs.at(-1) ?? "")
  );
}

function asksAboutDocument(words: string): boolean {
  return ASKS_ABOUT_DOCUMENT.test(words) && !ASKS_TO_USE_DOCUMENT.test(words);
}

function findParagraphStart(lines: readonly string[], from: number): number {
  let start = from;
  while (start > 0 && isProse(lines[start - 1]!)) start -= 1;
  return start;
}

function findTextLineBefore(lines: readonly string[], from: number): number {
  let line = from - 1;
  while (line >= 0 && !lines[line]!.trim()) line -= 1;
  return line;
}

function isProse(line: string): boolean {
  return line.trim() !== "" && !isListItem(line) && !isHeading(line);
}

function isHeading(paragraph: string): boolean {
  return /^#{1,6}\s[^\n]*$/u.test(paragraph);
}

function isListItem(line: string): boolean {
  return LIST_MARKER.test(line);
}
