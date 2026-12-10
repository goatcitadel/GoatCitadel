/**
 * Spoken-reply tags for channel connections whose voice mode is "tagged". The model marks a reply to be read aloud
 * with `[[tts]]`, or supplies the words to read in a `[[tts:text]]…[[/tts:text]]` block that is not shown. Markers
 * inside code are text, not tags.
 */

export interface VoiceReplyTags {
  /** The reply as delivered, without tags. */
  text: string;
  tagged: boolean;
  /** Words to read instead of the reply, from the `[[tts:text]]` blocks. */
  spoken?: string;
}

export const VOICE_REPLY_TAGGED_HINT =
  "Spoken replies: this conversation reads a reply aloud only when you add [[tts]] to it. " +
  "To have different words read aloud, put them in [[tts:text]]...[[/tts:text]]; that text is not shown.";

// Markdown code: fenced blocks of backticks or tildes, closed only by a fence of the same character at least as long
// (an unclosed fence runs to the end); indented blocks; and inline code closed by an equal-length backtick run.
const CODE =
  /(?:^|\n) {0,3}((`|~)\2{2,})[\s\S]*?(?:\n {0,3}\1\2*[ \t]*(?=\n|$)|$)|(?:^|\n[ \t]*\n)(?: {4}|\t)[^\n]*(?:\n(?: {4}|\t)[^\n]*)*|(?<!\x60)(\x60+)(?!\x60)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!\x60)\3(?!\x60)/g;
// Code is set aside behind these private-use marks while tags are read, so nothing inside code is touched.
const CODE_SLOT = /\uE000(\d+)\uE001/g;
// A block the model never closed runs to the end of the reply. A tag takes the spaces after it with it.
const SPOKEN_BLOCK = /\[\[\s*tts\s*:\s*text\s*\]\]([\s\S]*?)(?:\[\[\s*\/\s*tts\s*:\s*text\s*\]\][ \t]*|$)/gi;
const MARKER = /\[\[\s*tts\s*\]\][ \t]*/gi;
const TAG_FORMS = ["[[tts]]", "[[tts:text]]", "[[/tts:text]]"];

function readTags(reply: string, streaming: boolean): VoiceReplyTags {
  if (!reply.includes("[[")) return { text: reply, tagged: false };
  const code: string[] = [];
  const masked = reply.includes("\uE000") ? reply : reply.replace(CODE, (span) => `\uE000${code.push(span) - 1}\uE001`);
  const restore = (value: string) => value.replace(CODE_SLOT, (_slot, index: string) => code[Number(index)] ?? "");
  let tagged = false;
  const spokenParts: string[] = [];
  let shown = masked
    .replace(SPOKEN_BLOCK, (_block, words: string) => {
      tagged = true;
      const spokenWords = restore(words).trim();
      if (spokenWords) spokenParts.push(spokenWords);
      return "";
    })
    .replace(MARKER, () => {
      tagged = true;
      return "";
    });
  if (!tagged) return { text: reply, tagged: false };
  // Streaming text must only grow, so it is left as it comes; a finished reply loses the blank lines tags left.
  if (!streaming) shown = shown.replace(/\n{3,}/g, "\n\n");
  const spoken = spokenParts.join(" ") || undefined;
  const restored = restore(shown);
  const text = streaming ? restored : restored.trim();
  return spoken ? { text, tagged, spoken } : { text, tagged };
}

export function extractVoiceReplyTags(reply: string): VoiceReplyTags {
  const result = readTags(reply, false);
  return !result.text && result.spoken ? { ...result, text: result.spoken } : result;
}

/** Drops the start of a tag still arriving at the end of a streaming reply: `[`, `[[`, `[[tt`, `[[/tts:te`. */
function withoutTagStartAtEnd(text: string): string {
  const start = text.endsWith("[") && !text.endsWith("[[") ? text.length - 1 : text.lastIndexOf("[[");
  if (start < 0) return text;
  const tail = text.slice(start).replace(/\s+/g, "").toLowerCase();
  return TAG_FORMS.some((form) => form.startsWith(tail)) ? text.slice(0, start) : text;
}

/**
 * The reply as Chat shows it: no tags and no hidden spoken words. While a reply streams, the start of a tag still
 * arriving is held back, and what is shown only ever grows. Markers inside code stay as written.
 */
export function hideVoiceReplyTags(reply: string, options: { streaming?: boolean } = {}): string {
  if (!reply.includes("[")) return reply;
  if (!options.streaming) return readTags(reply, false).text;
  return withoutTagStartAtEnd(readTags(reply, true).text);
}
