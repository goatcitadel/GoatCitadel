import type { VoiceTalkLoopState } from "@goatcitadel/contracts";
import { floorInTurn, isVoice, loudThreshold, roomFloor, trackLevel, trackLoud, trackVoice } from "./voice-talk-noise";
import { spokenWords } from "./voice-talk-transcript";

const SPEECH_RMS = 0.01;
/** Higher than speech, so the reply leaking from the speakers into the microphone does not interrupt itself. */
const BARGE_IN_RMS = 0.02;
const BARGE_IN_PEAK = 0.08;
const MIN_SPEECH_SECONDS = 0.15;
const MIN_BARGE_IN_SECONDS = 0.25;
const END_OF_TURN_SILENCE_SECONDS = 3;
const MAX_TURN_SECONDS = 60;
/** Audio kept from before speech was noticed, so the first syllable is not cut off. */
const PRE_ROLL_SECONDS = 0.4;

export const VOICE_TALK_APPROVAL_NOTICE = "This needs your approval in Chat.";
export const VOICE_TALK_MICROPHONE_LOST_MESSAGE =
  "The microphone disconnected, so Talk stopped. Reconnect it, then start Talk again.";

export type VoiceTalkTurnOutcome =
  | { kind: "reply"; text: string }
  /** `resolved` settles with the rest of the turn once the operator has decided in Chat. */
  | { kind: "approval"; notice?: string; resolved: Promise<VoiceTalkTurnOutcome> };

export interface VoiceTalkMicrophone {
  sampleRate: number;
  close: () => void;
}

export interface VoiceTalkLoopSnapshot {
  state: VoiceTalkLoopState;
  waitingForApproval: boolean;
}

export interface VoiceTalkLoopDeps {
  /** `onEnded` reports that the device went away without being closed. */
  openMicrophone: (
    onFrame: (frame: Float32Array) => void,
    signal?: AbortSignal,
    onEnded?: () => void,
  ) => Promise<VoiceTalkMicrophone>;
  transcribe: (wav: Uint8Array, signal: AbortSignal) => Promise<string>;
  /** Sends an ordinary Chat turn. The loop never decides an approval. */
  sendTurn: (text: string, signal: AbortSignal) => Promise<VoiceTalkTurnOutcome>;
  /** Settles when playback ends. Aborting the signal must stop it. */
  speak: (text: string, signal: AbortSignal) => Promise<void>;
  onChange: (snapshot: VoiceTalkLoopSnapshot) => void;
  onError: (error: unknown) => void;
}

export interface VoiceTalkLoop {
  start: () => Promise<void>;
  stop: () => void;
  snapshot: () => VoiceTalkLoopSnapshot;
}

interface Capture {
  frames: readonly Float32Array[];
  /** Consecutive loud audio before a turn has begun. */
  loudSeconds: number;
  quietSeconds: number;
  turnSeconds: number;
  speaking: boolean;
  /** Whether each of the last few frames was loud. */
  recentLoud: readonly boolean[];
  /** The room's level when the turn began, if enough had been heard to know it. */
  roomBefore: number | undefined;
  /** The turn's first levels, which say how loud the talker is. */
  voice: readonly number[];
}

const EMPTY_CAPTURE: Capture = {
  frames: [],
  loudSeconds: 0,
  quietSeconds: 0,
  turnSeconds: 0,
  speaking: false,
  recentLoud: [],
  roomBefore: undefined,
  voice: [],
};
const IDLE: VoiceTalkLoopSnapshot = { state: "idle", waitingForApproval: false };

function measure(frame: Float32Array): { rms: number; peak: number } {
  let sum = 0;
  let peak = 0;
  for (const sample of frame) {
    sum += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  return { rms: frame.length > 0 ? Math.sqrt(sum / frame.length) : 0, peak };
}

function encodeWav(frames: readonly Float32Array[], sampleRate: number): Uint8Array {
  const dataBytes = frames.reduce((total, frame) => total + frame.length, 0) * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode("RIFF"), 0);
  view.setUint32(4, 36 + dataBytes, true);
  bytes.set(encoder.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(encoder.encode("data"), 36);
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (const frame of frames) {
    for (const sample of frame) {
      view.setInt16(offset, Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), true);
      offset += 2;
    }
  }
  return bytes;
}

/** A hands-free conversation: listen, transcribe, send a Chat turn, speak the reply, listen again. */
export function createVoiceTalkLoop(deps: VoiceTalkLoopDeps): VoiceTalkLoop {
  let current = IDLE;
  let capture = EMPTY_CAPTURE;
  /** Recent microphone levels while listening, kept between turns because the room does not change with them. */
  let levels: readonly number[] = [];
  /** Heard while transcribing. It is listened to only if the transcript turns out to be noise. */
  let heardMeanwhile: readonly Float32Array[] = [];
  let microphone: VoiceTalkMicrophone | undefined;
  /** Aborted by stop. */
  let run: AbortController | undefined;
  /** Aborted by stop or by the operator talking over the reply. */
  let playback: AbortController | undefined;

  const change = (state: VoiceTalkLoopState, waitingForApproval = false) => {
    if (current.state === state && current.waitingForApproval === waitingForApproval) return;
    current = { state, waitingForApproval };
    deps.onChange(current);
  };

  const releaseMicrophone = () => {
    const open = microphone;
    microphone = undefined;
    capture = EMPTY_CAPTURE;
    open?.close();
  };

  const stop = () => {
    run?.abort();
    run = undefined;
    playback?.abort();
    playback = undefined;
    releaseMicrophone();
    change("idle");
  };

  const fail = (owner: AbortController, error: unknown) => {
    if (owner.signal.aborted) return;
    stop();
    deps.onError(error);
  };

  const openMicrophone = async (owner: AbortController) => {
    const opened = await deps.openMicrophone(
      (frame) => {
        if (!owner.signal.aborted && microphone) hear(owner, frame, microphone.sampleRate);
      },
      owner.signal,
      () => fail(owner, new Error(VOICE_TALK_MICROPHONE_LOST_MESSAGE)),
    );
    if (owner.signal.aborted) opened.close();
    else microphone = opened;
  };

  /**
   * Returns false when the operator interrupted or stopped. An approval notice is read with the microphone off, so it
   * reports waiting rather than an interruptible reply.
   */
  const speak = async (owner: AbortController, text: string, approvalNotice = false): Promise<boolean> => {
    const own = new AbortController();
    playback = own;
    capture = EMPTY_CAPTURE;
    change("speaking", approvalNotice);
    try {
      await deps.speak(text, own.signal);
    } catch (error) {
      if (!own.signal.aborted) throw error;
    }
    if (playback === own) playback = undefined;
    return !own.signal.aborted && !owner.signal.aborted;
  };

  const waitForApproval = async (
    owner: AbortController,
    resolved: Promise<VoiceTalkTurnOutcome>,
    notice: string,
  ): Promise<VoiceTalkTurnOutcome | undefined> => {
    // Nothing said now can be part of the turn, so the microphone is off from the notice until the decision.
    releaseMicrophone();
    await speak(owner, notice, true);
    if (owner.signal.aborted) return undefined;
    change("idle", true);
    const outcome = await resolved;
    if (owner.signal.aborted) return undefined;
    if (outcome.kind === "reply") await openMicrophone(owner);
    return owner.signal.aborted ? undefined : outcome;
  };

  const runTurn = async (owner: AbortController, wav: Uint8Array, sampleRate: number) => {
    heardMeanwhile = [];
    change("transcribing");
    const text = spokenWords(await deps.transcribe(wav, owner.signal));
    if (owner.signal.aborted) return;
    const missed = text ? [] : heardMeanwhile;
    heardMeanwhile = [];
    if (text) {
      change("thinking");
      let outcome: VoiceTalkTurnOutcome | undefined = await deps.sendTurn(text, owner.signal);
      while (!owner.signal.aborted && outcome?.kind === "approval") {
        outcome = await waitForApproval(owner, outcome.resolved, outcome.notice ?? VOICE_TALK_APPROVAL_NOTICE);
      }
      if (owner.signal.aborted || outcome?.kind !== "reply") return;
      // An interruption has already moved the loop back to listening, with the new words captured.
      if (outcome.text.trim() && !(await speak(owner, outcome.text))) return;
    }
    capture = EMPTY_CAPTURE;
    change("listening");
    for (const frame of missed) hear(owner, frame, sampleRate);
  };

  const hear = (owner: AbortController, frame: Float32Array, sampleRate: number) => {
    if (current.state === "transcribing") heardMeanwhile = [...heardMeanwhile, frame.slice()];
    if (current.state !== "listening" && current.state !== "speaking") return;
    const interrupting = current.state === "speaking";
    const seconds = frame.length / sampleRate;
    const { rms, peak } = measure(frame);
    // The reply leaking into the microphone is not the room, so only listening teaches the noise floor.
    if (!interrupting) levels = trackLevel(levels, rms, seconds);
    const floor = capture.speaking
      ? floorInTurn(capture.roomBefore, capture.voice, levels, seconds)
      : roomFloor(levels, seconds);
    const threshold = loudThreshold(interrupting ? BARGE_IN_RMS : SPEECH_RMS, floor, capture.speaking);
    const loud = rms >= threshold && (!interrupting || peak >= BARGE_IN_PEAK);
    const recentLoud = trackLoud(capture.recentLoud, loud);

    if (!capture.speaking) {
      const loudSeconds = loud ? capture.loudSeconds + seconds : 0;
      const kept = Math.ceil((PRE_ROLL_SECONDS + loudSeconds) / seconds);
      const frames = [...capture.frames, frame.slice()].slice(-kept);
      const speaking = loudSeconds >= (interrupting ? MIN_BARGE_IN_SECONDS : MIN_SPEECH_SECONDS);
      capture = {
        frames,
        loudSeconds,
        quietSeconds: 0,
        turnSeconds: frames.length * seconds,
        speaking,
        recentLoud,
        roomBefore: floor,
        voice: loud ? trackVoice(capture.voice, rms, seconds) : [],
      };
      if (speaking && interrupting) {
        playback?.abort();
        playback = undefined;
        change("listening");
      }
      return;
    }

    capture = {
      ...capture,
      frames: [...capture.frames, frame.slice()],
      quietSeconds: loud && isVoice(recentLoud) ? 0 : capture.quietSeconds + seconds,
      turnSeconds: capture.turnSeconds + seconds,
      recentLoud,
      voice: trackVoice(capture.voice, rms, seconds),
    };
    if (capture.quietSeconds < END_OF_TURN_SILENCE_SECONDS && capture.turnSeconds < MAX_TURN_SECONDS) return;
    const { frames } = capture;
    capture = EMPTY_CAPTURE;
    const wav = encodeWav(frames, sampleRate);
    runTurn(owner, wav, sampleRate).catch((error: unknown) => fail(owner, error));
  };

  return {
    start: async () => {
      if (run) return;
      const owner = new AbortController();
      run = owner;
      try {
        await openMicrophone(owner);
        if (!owner.signal.aborted) change("listening");
      } catch (error) {
        fail(owner, error);
      }
    },
    stop,
    snapshot: () => current,
  };
}
