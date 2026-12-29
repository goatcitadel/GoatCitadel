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

/**
 * The user's own words in a message that may also carry a pasted document. What a document talks about is not what the
 * user asks for: a pasted project guide names tests, fixes and files on every page.
 *
 * Words that point at the document ("the document above", "the spec below") say which end the request is at. Without
 * them, only a message laid out as a document is read by its two ends. Any other long message is all the user's.
 */
export function readOwnRequest(content: string): string {
  const text = content.replace(/\r\n?/gu, "\n").trim();
  if (text.length < MIN_PASTED_CHARS) return content;
  const paragraphs = text.split(/\n\s*\n/u).map((paragraph) => paragraph.trim());
  const opening = (paragraphs.find((paragraph) => !isHeading(paragraph)) ?? "").slice(0, REQUEST_CHARS);

  const closingLines = text.slice(-REQUEST_CHARS).split("\n");
  const pointer = closingLines.reduce(
    (last, line, index) => (!isListItem(line) && POINTS_BACK.test(line) ? index : last),
    -1,
  );
  if (pointer >= 0 && !OPENS_WITH_WORK.test(opening)) return closingLines.slice(pointer).join("\n").trim();
  if (POINTS_AHEAD.test(opening)) return opening;
  if ((text.match(/^#{1,6}\s/gmu)?.length ?? 0) < MIN_DOCUMENT_HEADINGS) return content;
  return `${opening}\n\n${(paragraphs.at(-1) ?? "").slice(-REQUEST_CHARS)}`;
}

function isHeading(paragraph: string): boolean {
  return /^#{1,6}\s[^\n]*$/u.test(paragraph);
}

function isListItem(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s/u.test(line);
}
