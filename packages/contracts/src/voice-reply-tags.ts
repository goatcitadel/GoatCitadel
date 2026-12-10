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

// Fenced and indented blocks take precedence over inline code. A fence closes with the same character and length or longer.
const BLOCK_CODE =
  /(?:^|\n) {0,3}(?=\x60{3,}[^\x60\n]*(?:\n|$)|~{3,})((`|~)\2{2,})(?!\2)[\s\S]*?(?:\n {0,3}\1\2*[ \t]*\r?(?=\n|$)|$)|(?:^|\r?\n[ \t]*\r?\n)(?: {4}|\t)[^\n]*(?:\n(?: {4}|\t)[^\n]*)*/
    .source;
// An odd run of backslashes escapes one opening backtick. A later backtick can still open a span.
const INLINE_OPENER = /(?=\x60)(?:(?<![\x60\\])|(?<=(?<!\\)(?:\\\\)+)|(?<=(?<!\\)(?:\\\\)*\\\x60))(\x60+)(?!\x60)/
  .source;
const PARAGRAPH_CHAR = /(?:(?!\r?\n[ \t]*\r?\n)[\s\S])/.source;
const CODE = new RegExp(String.raw`${BLOCK_CODE}|${INLINE_OPENER}${PARAGRAPH_CHAR}*?(?<!\x60)\3(?!\x60)|\uE000`, "g");
const STREAM_CODE = new RegExp(`${CODE.source}|(${INLINE_OPENER}${PARAGRAPH_CHAR}*$)`, "g");
// Code and literal slot openers are set aside while tags are read, so only generated slots are restored.
const CODE_SLOT = /\uE000(\d+)\uE001/g;
// A block the model never closed runs to the end of the reply. A tag takes the spaces after it with it.
const SPOKEN_BLOCK = /\[\[\s*tts\s*:\s*text\s*\]\]([\s\S]*?)(?:\[\[\s*\/\s*tts\s*:\s*text\s*\]\][ \t]*|$)/gi;
const MARKER = /\[\[\s*tts\s*\]\][ \t]*/gi;
const TAG_FORMS = ["[[tts]]", "[[tts:text]]", "[[/tts:text]]"];

function readTags(reply: string, streaming: boolean): VoiceReplyTags {
  if (!streaming && !reply.includes("[[")) return { text: reply, tagged: false };
  const code: string[] = [];
  let masked = "";
  let end = 0;
  for (const match of reply.matchAll(streaming ? STREAM_CODE : CODE)) {
    const [span, , fenceChar, inline, unfinished] = match;
    masked += reply.slice(end, match.index);
    end = match.index + span.length;
    // Backticks later on a fence's opening line could turn it into inline code. Keep the
    // indentation visible but wait until a newline confirms the opening line.
    if (streaming && fenceChar === "`" && end === reply.length && !span.trimStart().includes("\n")) {
      masked += span.slice(0, span.indexOf("`"));
      break;
    }
    // A closing run at the stream's edge may still grow, so wait for its following character.
    if (unfinished || (streaming && inline && end === reply.length)) break;
    masked += `\uE000${code.push(span) - 1}\uE001`;
  }
  masked += reply.slice(end);
  const restore = (value: string) => value.replace(CODE_SLOT, (_slot, index: string) => code[Number(index)] ?? "");
  let tagged = false;
  const spokenParts: string[] = [];
  const input = streaming ? withoutTagStartAtEnd(masked) : masked;
  let shown = input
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
  if (!tagged && !streaming) return { text: reply, tagged: false };
  // Streaming text must only grow, so it is left as it comes; a finished reply loses the blank lines tags left.
  if (!streaming) shown = shown.replace(/\n{3,}/g, "\n\n");
  const spoken = spokenParts.join(" ") || undefined;
  const text = streaming ? restore(shown) : restore(shown).trim();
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
  return TAG_FORMS.some((form) => tail.length < form.length && form.startsWith(tail)) ? text.slice(0, start) : text;
}

/**
 * The reply as Chat shows it: no tags and no hidden spoken words. While a reply streams, the start of a tag still
 * arriving is held back, and what is shown only ever grows. Markers inside code stay as written.
 */
export function hideVoiceReplyTags(reply: string, options: { streaming?: boolean } = {}): string {
  return readTags(reply, options.streaming === true).text;
}
