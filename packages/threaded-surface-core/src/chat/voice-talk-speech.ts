import type { VoiceSynthesizeResponse } from "@goatcitadel/contracts";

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

/** A piece this short plays for about four seconds: long enough to prepare the next one. */
const MIN_PIECE_CHARS = 60;
/** About 15 seconds of speech, so an interrupted reply has little left to make. */
const MAX_PIECE_CHARS = 250;
/** Full stops that don't end a sentence: titles, common abbreviations and initials. */
const NOT_A_SENTENCE_END = /(?:^|[\s(])(?:Dr|Mr|Mrs|Ms|Prof|St|Sr|Jr|vs|e\.g|i\.e|\p{Lu})\.$/u;

/** Where the matches end, leaving out those that would make too short a piece. */
function endsOf(pattern: RegExp, text: string): number[] {
  return [...text.matchAll(pattern)]
    .map((match) => match.index + match[0].length)
    .filter((end) => end >= MIN_PIECE_CHARS);
}

/**
 * Splits a reply into pieces to speak one after another. The first is the shortest run of whole sentences worth
 * playing, so speech starts soon. The others are longer, and a sentence is only cut when it is too long for one piece.
 */
export function splitForSpeech(text: string): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest) {
    const window = rest.slice(0, MAX_PIECE_CHARS + 1);
    const sentences = endsOf(/[.!?…]["'”’)\]]*(?=\s)/g, window).filter(
      (end) => !NOT_A_SENTENCE_END.test(window.slice(0, end)),
    );
    const whole = pieces.length === 0 ? sentences[0] : undefined;
    const end =
      whole ??
      (rest.length <= MAX_PIECE_CHARS
        ? rest.length
        : (sentences.at(-1) ??
          endsOf(/[,;:](?=\s)/g, window).at(-1) ??
          // Not beside a number if possible: "$10 million" and "100 - 25" are each read as a whole.
          endsOf(/\p{L}(?=\s)/gu, window).at(-1) ??
          endsOf(/\S(?=\s)/g, window).at(-1) ??
          MAX_PIECE_CHARS));
    pieces.push(rest.slice(0, end));
    rest = rest.slice(end).trim();
  }
  return pieces;
}

export interface ReplySpeakerDeps {
  /** The computer's voice, through the Gateway. Aborting the signal stops it there too. */
  synthesize: (text: string, signal: AbortSignal) => Promise<VoiceSynthesizeResponse>;
  /** Settles when playback ends; aborting the signal must stop it. */
  play: (audio: VoiceSynthesizeResponse, signal: AbortSignal) => Promise<void>;
  /** The browser's own voice, used when the computer's voice is unavailable. */
  speakWithBrowser: (text: string, signal: AbortSignal) => Promise<void>;
}

export function createReplySpeaker(deps: ReplySpeakerDeps) {
  const prepare = (piece: string | undefined, signal: AbortSignal) => {
    const audio = piece ? deps.synthesize(piece, signal) : undefined;
    // A prepared piece that is never played must not surface as an unhandled rejection.
    audio?.catch(() => undefined);
    return audio;
  };
  return {
    speak: async (text: string, signal: AbortSignal): Promise<void> => {
      if (signal.aborted) return;
      const pieces = splitForSpeech(text);
      const making = new AbortController();
      const stopMaking = () => making.abort();
      signal.addEventListener("abort", stopMaking, { once: true });
      let index = 0;
      try {
        // The next piece is prepared while the current one plays.
        for (let next = prepare(pieces[0], making.signal); next; index += 1) {
          const audio = await next;
          if (signal.aborted) return;
          next = prepare(pieces[index + 1], making.signal);
          await deps.play(audio, signal);
          if (signal.aborted) return;
        }
      } catch {
        if (signal.aborted) return;
        // Not made, or not playable here: the browser's voice reads the rest, so the next piece isn't needed either.
        stopMaking();
        await deps.speakWithBrowser(pieces.slice(index).join(" "), signal);
      } finally {
        signal.removeEventListener("abort", stopMaking);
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
