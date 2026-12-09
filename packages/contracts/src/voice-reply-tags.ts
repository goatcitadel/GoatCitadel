/**
 * Spoken-reply tags for channel connections whose voice mode is "tagged". The model marks a reply to be read aloud
 * with `[[tts]]`, or supplies the words to read in a `[[tts:text]]…[[/tts:text]]` block that is not shown. Markers
 * inside code are text, not tags.
 */

export interface VoiceReplyTags {
  /** The reply as delivered, without tags. */
  text: string;
  tagged: boolean;
  /** Words to read instead of the reply, from a `[[tts:text]]` block. */
  spoken?: string;
}

export const VOICE_REPLY_TAGGED_HINT =
  "Spoken replies: this conversation reads a reply aloud only when you add [[tts]] to it. " +
  "To have different words read aloud, put them in [[tts:text]]...[[/tts:text]]; that text is not shown.";

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
// A block the model never closed runs to the end of the reply.
const SPOKEN_BLOCK = /\[\[\s*tts\s*:\s*text\s*\]\]([\s\S]*?)(?:\[\[\s*\/\s*tts\s*:\s*text\s*\]\]|$)/gi;
/** The start of a tag still arriving at the end of a streaming reply: `[[`, `[[tt`, `[[tts:te`, `[[/tts:text]`. */
const PARTIAL_TAG_AT_END = /\[\[\s*\/?\s*(?:t(?:t(?:s(?:\s*(?::\s*(?:t(?:e(?:x(?:t\s*\]?)?)?)?)?|\]))?)?)?)?$/i;
const MARKER = /\[\[\s*tts\s*\]\]/gi;

export function extractVoiceReplyTags(reply: string): VoiceReplyTags {
  let tagged = false;
  let spoken: string | undefined;
  const untag = (prose: string) =>
    prose
      .replace(SPOKEN_BLOCK, (_block, words: string) => {
        tagged = true;
        spoken ??= words.trim() || undefined;
        return "";
      })
      .replace(MARKER, () => {
        tagged = true;
        return "";
      });

  let text = "";
  let last = 0;
  for (const match of reply.matchAll(CODE)) {
    text += untag(reply.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  text += untag(reply.slice(last));
  if (!tagged) return { text: reply, tagged: false };
  const tidy = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return spoken ? { text: tidy, tagged, spoken } : { text: tidy, tagged };
}

/**
 * The reply as Chat shows it: no tags and no hidden spoken words. While a reply streams, a tag still arriving at the
 * end is hidden too, so it never flashes on screen. Markers inside code stay as written.
 */
export function hideVoiceReplyTags(reply: string, options: { streaming?: boolean } = {}): string {
  if (!reply.includes("[[")) return reply;
  const shown = extractVoiceReplyTags(reply).text;
  return options.streaming ? shown.replace(PARTIAL_TAG_AT_END, "").trimEnd() : shown;
}
