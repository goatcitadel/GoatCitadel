import { synthesizeVoice } from "@goatcitadel/mission-control-shared/api/voice";
import { createReplySpeaker, playSynthesizedAudio, speakableText, speakWithBrowserVoice } from "./voice-talk-speech";

const speaker = createReplySpeaker({
  synthesize: (text, signal) => synthesizeVoice({ text }, signal),
  play: playSynthesizedAudio,
  speakWithBrowser: speakWithBrowserVoice,
});

/**
 * Reads a finished Chat reply aloud: the computer's voice first, the browser's voice when that is unavailable. A
 * reply's hidden spoken words, when it has them, are read instead of its text. Never rejects; aborting stops it.
 */
export async function speakChatReply(reply: string, signal: AbortSignal): Promise<void> {
  // The tag reader loads with the first spoken reply, not at Chat startup.
  const { extractVoiceReplyTags } = await import("@goatcitadel/contracts/voice-reply-tags");
  if (signal.aborted) return;
  const tags = extractVoiceReplyTags(reply);
  const text = speakableText(tags.spoken ?? tags.text);
  if (!text) return;
  try {
    await speaker.speak(text, signal);
  } catch {
    // No voice could read it; the reply is still on screen.
    return;
  }
}
