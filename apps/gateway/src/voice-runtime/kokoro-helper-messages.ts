/** What the Gateway and the speech helper say to each other. */

export type KokoroHelperRequest =
  | { type: "speak"; id: number; text: string; speakerId: number; lang: string }
  | { type: "cancel"; id: number };

export type KokoroHelperReply =
  | { type: "ready" }
  /** Kokoro couldn't be loaded, and the helper ends. */
  | { type: "unusable"; message: string }
  /** One more sentence is done. */
  | { type: "progress"; id: number }
  | { type: "audio"; id: number; wav: Uint8Array }
  | { type: "cancelled"; id: number }
  | { type: "failed"; id: number; message: string };

/** Marks the process as the helper, so importing the entry file anywhere else does nothing. */
export const KOKORO_HELPER_FLAG = "--kokoro-speech-helper";
