/**
 * Tells speech from the room. The tracked noise floor is adapted from OpenClaw, and the reachable ceiling and the
 * mostly-loud window from Hermes Agent (both MIT, see THIRD_PARTY_NOTICES.md).
 */

const WINDOW_SECONDS = 5;
/** Less history than this says nothing about the room. */
const MIN_HISTORY_SECONDS = 1;
/** The quietest tenth of the window is the room; a few louder moments do not change it. */
const FLOOR_QUANTILE = 0.1;
/** A turn's first moments say how loud the talker is. */
const VOICE_SECONDS = 1;
/** A level this close to the talker's, as a share of it, may be the talker and not the room. */
const VOICE_LOWEST = 0.75;
const VOICE_HIGHEST = 1.3;
/** Nobody talks this long without a breath, so by then even a level like the talker's is the room. */
const LONGEST_BREATH_SECONDS = 15;
const START_OVER_FLOOR = 2;
/** Lower than starting, so a quiet talker's softer words do not end the turn they are in. */
const CONTINUE_OVER_FLOOR = 1.5;
/** However loud the room, a talker can still be heard above this level. */
const MAX_THRESHOLD = 0.05;

/** Voice keeps a turn open when it fills most of this window; a click or a knock does not. */
const VOICE_WINDOW_FRAMES = 5;
const VOICE_WINDOW_LOUD_FRAMES = 3;

/** Adds one frame's level to the recent levels, dropping those too old to matter. */
export function trackLevel(levels: readonly number[], rms: number, frameSeconds: number): readonly number[] {
  return [...levels, rms].slice(-Math.ceil(LONGEST_BREATH_SECONDS / frameSeconds));
}

function quantile(levels: readonly number[], portion: number): number {
  return [...levels].sort((left, right) => left - right)[Math.floor(levels.length * portion)] ?? 0;
}

/** The level the last `seconds` rarely fell below. */
function floorOver(levels: readonly number[], frameSeconds: number, seconds: number): number {
  return quantile(levels.slice(-Math.ceil(seconds / frameSeconds)), FLOOR_QUANTILE);
}

/** The room's level, or undefined while too little has been heard to say. */
export function roomFloor(levels: readonly number[], frameSeconds: number): number | undefined {
  return levels.length * frameSeconds < MIN_HISTORY_SECONDS
    ? undefined
    : floorOver(levels, frameSeconds, WINDOW_SECONDS);
}

/** Collects the levels that say how loud the talker is. */
export function trackVoice(voice: readonly number[], rms: number, frameSeconds: number): readonly number[] {
  return voice.length * frameSeconds < VOICE_SECONDS ? [...voice, rms] : voice;
}

/**
 * The room's level during a turn. Even speech must not pass for the room and end its own turn, so while the recent
 * level is like the talker's, the room is what it was at the start. `before` is undefined when that was not known.
 */
export function floorInTurn(
  before: number | undefined,
  voice: readonly number[],
  levels: readonly number[],
  frameSeconds: number,
): number | undefined {
  const recent = roomFloor(levels, frameSeconds);
  if (before === undefined || recent === undefined) return recent;
  const talker = quantile(voice, 0.5);
  if (recent < talker * VOICE_LOWEST || recent > talker * VOICE_HIGHEST) return recent;
  if (levels.length * frameSeconds < LONGEST_BREATH_SECONDS) return Math.min(before, recent);
  return Math.min(recent, Math.max(before, floorOver(levels, frameSeconds, LONGEST_BREATH_SECONDS)));
}

/** The level a frame must reach to count as loud: `base` in a quiet room, higher over steady noise. */
export function loudThreshold(base: number, floor: number | undefined, inTurn: boolean): number {
  return Math.max(base, Math.min((floor ?? 0) * (inTurn ? CONTINUE_OVER_FLOOR : START_OVER_FLOOR), MAX_THRESHOLD));
}

export function trackLoud(recent: readonly boolean[], loud: boolean): readonly boolean[] {
  return [...recent, loud].slice(-VOICE_WINDOW_FRAMES);
}

export function isVoice(recent: readonly boolean[]): boolean {
  return recent.filter(Boolean).length >= VOICE_WINDOW_LOUD_FRAMES;
}
