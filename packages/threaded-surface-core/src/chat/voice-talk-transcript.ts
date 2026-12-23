/** What whisper writes for a sound that is not speech, such as "(beep)", "[BLANK_AUDIO]" or "*coughs*". */
const SOUND_LABEL = /\([^()]*\)|\[[^[\]]*\]|\*[^*]*\*|♪[^♪]*♪/gu;

/**
 * Captions whisper invents for near-silence. Adapted from Hermes Agent (MIT, see THIRD_PARTY_NOTICES.md), without its
 * "thank you", "ok" and "bye", which are things an operator says to Talk.
 */
const INVENTED_CAPTIONS = new Set([
  "thanks for watching",
  "thank you for watching",
  "please subscribe",
  "like and subscribe",
  "subscribe to my channel",
  "you",
]);

/** The transcript as it was said, or "" when it holds only sound labels or a caption whisper invented. */
export function spokenWords(transcript: string): string {
  const text = transcript.trim();
  const phrases = text
    .replace(SOUND_LABEL, "\n")
    .toLowerCase()
    .split(/[.!\n]+/u)
    .map((phrase) => phrase.trim())
    .filter((phrase) => /[\p{L}\p{N}]/u.test(phrase));
  return phrases.every((phrase) => INVENTED_CAPTIONS.has(phrase)) ? "" : text;
}
