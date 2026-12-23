/**
 * Tells speech from the room. The tracked noise floor is adapted from OpenClaw, and the reachable ceiling and the
 * mostly-loud window from Hermes Agent (both MIT, see THIRD_PARTY_NOTICES.md).
 */

const WINDOW_SECONDS = 5;
/** Less history than this says nothing about the room. */
const MIN_HISTORY_SECONDS = 1;
/** Speech dips between words, so the quietest tenth of the window is the room even while someone talks. */
const FLOOR_QUANTILE = 0.1;
const START_OVER_FLOOR = 2;
/** Lower than starting, so a quiet talker's softer words do not end the turn they are in. */
const CONTINUE_OVER_FLOOR = 1.5;
/** However loud the room, a talker can still be heard above this level. */
const MAX_THRESHOLD = 0.05;

/** Voice keeps a turn open when it fills most of this window; a click or a knock does not. */
const VOICE_WINDOW_FRAMES = 5;
const VOICE_WINDOW_LOUD_FRAMES = 3;

/** Adds one frame's level to the recent levels, dropping those older than the window. */
export function trackLevel(levels: readonly number[], rms: number, frameSeconds: number): readonly number[] {
  return [...levels, rms].slice(-Math.ceil(WINDOW_SECONDS / frameSeconds));
}

/** The level a frame must reach to count as loud: `base` in a quiet room, higher over steady noise. */
export function loudThreshold(base: number, levels: readonly number[], frameSeconds: number, inTurn: boolean): number {
  if (levels.length * frameSeconds < MIN_HISTORY_SECONDS) return base;
  const floor = [...levels].sort((left, right) => left - right)[Math.floor(levels.length * FLOOR_QUANTILE)] ?? 0;
  return Math.max(base, Math.min(floor * (inTurn ? CONTINUE_OVER_FLOOR : START_OVER_FLOOR), MAX_THRESHOLD));
}

export function trackLoud(recent: readonly boolean[], loud: boolean): readonly boolean[] {
  return [...recent, loud].slice(-VOICE_WINDOW_FRAMES);
}

export function isVoice(recent: readonly boolean[]): boolean {
  return recent.filter(Boolean).length >= VOICE_WINDOW_LOUD_FRAMES;
}
