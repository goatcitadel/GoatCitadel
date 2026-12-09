import { VOICE_SYNTHESIZE_MAX_CHARS, type VoiceSynthesizeResponse } from "@goatcitadel/contracts";

/** About three minutes of speech; anything longer is better read in Chat. */
export const VOICE_TALK_MAX_SPOKEN_CHARS = 3_000;
const REST_IN_CHAT = "The rest is in Chat.";

/** Turns a Markdown reply into sentences worth hearing. */
export function speakableText(markdown: string): string {
  const plain = markdown
    .replace(/```[\s\S]*?(```|$)/g, "\nThe code is shown in Chat.\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "the link in Chat")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(\S(?:[\s\S]*?\S)?)\1/g, "$2")
    .replace(/\|/g, " ")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (/[.!?:;]$/.test(line) ? line : `${line}.`))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= VOICE_TALK_MAX_SPOKEN_CHARS) return plain;
  const cut = plain.slice(0, VOICE_TALK_MAX_SPOKEN_CHARS);
  const sentenceEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  const kept = sentenceEnd > VOICE_TALK_MAX_SPOKEN_CHARS / 2 ? cut.slice(0, sentenceEnd + 1) : `${cut.trimEnd()}…`;
  return `${kept} ${REST_IN_CHAT}`;
}

/** Splits text into pieces the synthesize route accepts, preferring sentence boundaries. */
export function splitForSynthesis(text: string, limit = VOICE_SYNTHESIZE_MAX_CHARS): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const boundary = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "));
    const space = window.lastIndexOf(" ");
    const end = boundary > 0 ? boundary + 1 : space > 0 ? space : limit;
    pieces.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

export interface ReplySpeakerDeps {
  /** The computer's voice (Piper through the Gateway). */
  synthesize: (text: string) => Promise<VoiceSynthesizeResponse>;
  /** Settles when playback ends; aborting the signal must stop it. */
  play: (audio: VoiceSynthesizeResponse, signal: AbortSignal) => Promise<void>;
  /** The browser's own voice, used when the computer's voice is unavailable. */
  speakWithBrowser: (text: string, signal: AbortSignal) => Promise<void>;
}

export function createReplySpeaker(deps: ReplySpeakerDeps) {
  return {
    speak: async (text: string, signal: AbortSignal): Promise<void> => {
      const pieces = splitForSynthesis(text);
      // The next piece is prepared while the current one plays.
      let next: Promise<VoiceSynthesizeResponse> | undefined = pieces[0] ? deps.synthesize(pieces[0]) : undefined;
      for (let index = 0; index < pieces.length && next; index += 1) {
        if (signal.aborted) return;
        let audio: VoiceSynthesizeResponse;
        try {
          audio = await next;
        } catch {
          await deps.speakWithBrowser(pieces.slice(index).join(" "), signal);
          return;
        }
        if (signal.aborted) return;
        const following = pieces[index + 1];
        next = following ? deps.synthesize(following) : undefined;
        // An unused prepared piece must not surface as an unhandled rejection.
        next?.catch(() => undefined);
        try {
          await deps.play(audio, signal);
        } catch {
          if (signal.aborted) return;
          // Audio the computer made but the browser can't play: read the rest with the browser's voice instead.
          await deps.speakWithBrowser(pieces.slice(index).join(" "), signal);
          return;
        }
      }
    },
  };
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Plays synthesized audio through an audio element; the shell CSP allows `blob:` media. */
export function playSynthesizedAudio(audio: VoiceSynthesizeResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const bytes = decodeBase64(audio.bytesBase64);
  const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], { type: audio.mimeType }));
  const element = new Audio(url);
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      signal.removeEventListener("abort", onAbort);
      element.onended = null;
      element.onerror = null;
      element.pause();
      URL.revokeObjectURL(url);
      if (error) reject(error instanceof Error ? error : new Error("The reply couldn't be played."));
      else resolve();
    };
    const onAbort = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });
    element.onended = () => finish();
    element.onerror = () => finish(new Error("The reply couldn't be played."));
    element.play().catch(finish);
  });
}

/** Speaks with the browser's built-in voice. */
export function speakWithBrowserVoice(text: string, signal: AbortSignal): Promise<void> {
  if (typeof window === "undefined" || typeof window.speechSynthesis === "undefined") {
    return Promise.reject(new Error("No voice is available to read the reply aloud."));
  }
  if (signal.aborted) return Promise.resolve();
  const synthesis = window.speechSynthesis;
  return new Promise<void>((resolve, reject) => {
    const utterance = new window.SpeechSynthesisUtterance(text);
    const finish = () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    // Cancelling, ours or a newer reply's, reports "interrupted" or "canceled"; anything else is a real failure.
    const fail = (event: { error?: string }) => {
      if (signal.aborted || event.error === "interrupted" || event.error === "canceled") return finish();
      signal.removeEventListener("abort", onAbort);
      reject(new Error("The reply couldn't be read aloud."));
    };
    const onAbort = () => {
      synthesis.cancel();
      finish();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    utterance.onend = finish;
    utterance.onerror = fail;
    synthesis.cancel();
    synthesis.speak(utterance);
  });
}
