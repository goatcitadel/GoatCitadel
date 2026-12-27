/*
 * One set of patterns for requests about someone's own notes. Chat offers the note tools for them and never starts a
 * web search with their words. Public questions about Obsidian, a vault or another kind of note stay out of it.
 */

const WORD = String.raw`[\p{L}\p{N}'-]+\s+`;
/** A note someone wrote; not release notes, bank notes, news of note, a phone called Note or a note-taking app. */
const NOTE = String.raw`(?<!\b(?:release|patch|update|speaker|show|liner|program(?:me)?|bank|treasury|year|euro|pound|dollar|galaxy|redmi|samsung)\s+)(?!(?<=\bof\s+)note\b)notes?\b(?![\s-]+(?:apps?|taking)\b)`;
/** What follows Obsidian as a product or a company, or a vault such as the one at Fort Knox. */
const PUBLIC_PLACE = String.raw`'s\b|\s+(?:app|at|community|docs|entertainment|forums?|of|plugins?|pricing|publish|sync|themes?|website)\b`;
/** The place that holds the notes. */
const VAULT = String.raw`(?:(?:(?:the|this)\s+)?obsidian(?:\s+vaults?)?|(?:the|this)\s+vaults?)\b(?!${PUBLIC_PLACE})`;
/** "The latest changes in Obsidian" are changes to the product, not something a note says. */
const PRODUCT_WORD = String.raw`(?:new|news|bugs?|chang\w+|features?|plugins?|shortcuts?|themes?|updates?)`;
/** "What did version 1.9 add to Obsidian?": it wasn't the person who added something. */
const PRODUCT_SUBJECT = String.raw`(?:apps?|plugins?|releases?|updates?|versions?(?:\s+[\d.]+)?)`;

const OWN_NOTES_CUES = [
  // "[[Garden Plan]]", the way Obsidian links to a note. A test in a shell script has a space after the brackets.
  String.raw`\[\[(?![\s:])[^[\]\n]+\]\]`,
  // "what did I write about Dana", "have we ever noted anything", "the page where I wrote it down".
  String.raw`\b(?:did|have|had)\s+(?:i|we)\s+(?:ever\s+|already\s+)?(?:write|written|noted?|jot(?:ted)?)\b`,
  String.raw`\b(?:i|we)\s+(?:wrote|noted|jotted)\b`,
  // "do we already have a meeting note about Dana".
  String.raw`\b(?:do|did)\s+(?:i|we)\s+(?:already\s+|ever\s+|still\s+)?(?:have|keep|make)\s+(?:a|an)\s+(?:${WORD}){0,2}${NOTE}`,
  // "my notes", "our last meeting notes", "my note Garden", "my Obsidian".
  String.raw`\b(?:my|our)\s+(?:(?:${WORD}){0,3}(?:${NOTE}|(?:journals?|diar(?:y|ies)|vaults?)\b)|obsidian\b(?!${PUBLIC_PLACE}))`,
  // "the note Shopping", "the latest meeting notes", "today's note", "search notes for", "save it in a new note".
  String.raw`\b(?:the|this|that|any|which|last|latest|recent|today's|yesterday's|search|check|read|open|(?:in|into|to)\s+(?:a|an|another))\s+(?:${WORD}){0,2}${NOTE}`,
  String.raw`\b(?:today's|yesterday's)\s+(?:journal|diary)\b`,
].map((cue) => new RegExp(cue, "iu"));

/** Obsidian or a vault as the place to look or to put something. */
const NOTES_PLACE_CUES = [
  // "search the vault", "look in Obsidian", "what does the vault say".
  String.raw`\b(?:search|check|read|open|browse|scan|(?:look|go|search)\s+(?:in|inside|through))\s+${VAULT}|\b${VAULT}\s+says?\b`,
  // "is there anything on tulips in Obsidian", "tell me about Falcon from the vault".
  String.raw`\b(?:anything|something|(?:a|any|which)\s+${NOTE}|pages?|look|search|check|read|find|show|tell|give|list|pull|summari[sz]e)\b[^.!?\n]{0,200}?(?<!\b${PRODUCT_WORD}\s+)\b(?:in|inside|from|through)\s+${VAULT}`,
  // "put the list in the vault"; not "write how it compares to Obsidian".
  String.raw`\b(?<!\b${PRODUCT_SUBJECT}\s+)(?:add|append|put|save|write|create|copy|paste|send|log|jot|keep|make|record|remember|store|track|(?<=^|please\s+)note)\b(?:[^.!?\n]{0,200}?\b(?:in|into|inside)|(?:(?!\bcompar)[^.!?\n]){0,200}?\bto)\s+${VAULT}`,
].map((cue) => new RegExp(cue, "iu"));

/** "How do I add an image in Obsidian?" and "check if tables work in Obsidian" ask about the product. */
const HOW_TO =
  /\bhow\s+(?:do|does|can|could|should|to)\b|\bways?\s+to\b|\b(?:how|if|whether)\b[^.!?\n]{0,200}?\bworks?\s+in\b/iu;

/** Whether the text looks for something in Obsidian or a vault, or puts something there. */
export function namesNotesPlace(text: string): boolean {
  return !HOW_TO.test(text) && NOTES_PLACE_CUES.some((cue) => cue.test(text));
}

/** Whether the text is about the person's own notes, so that its words are private. */
export function refersToOwnNotes(text: string): boolean {
  return OWN_NOTES_CUES.some((cue) => cue.test(text)) || namesNotesPlace(text);
}

/** "Obsidian", "a vault" or "make a note" can be about anything. */
const NOTES_MENTION = new RegExp(
  String.raw`\bobsidian\b|\bvaults?\b|\b(?:a|an|another|new)\s+(?:${WORD}){0,2}${NOTE}`,
  "iu",
);

/** Whether Chat should offer the note tools up front. A mention is enough, because a loose match costs only their schemas. */
export function hasNotesIntent(content: string): boolean {
  const text = content.replace(/’/gu, "'");
  return NOTES_MENTION.test(text) || refersToOwnNotes(text);
}
