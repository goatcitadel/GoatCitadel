import { describe, expect, it, vi } from "vitest";
import {
  createVoiceTalkLoop,
  VOICE_TALK_MICROPHONE_LOST_MESSAGE,
  type VoiceTalkLoopDeps,
  type VoiceTalkTurnOutcome,
} from "./voice-talk-loop";

const FRAME_SAMPLES = 1_280;
const FRAMES_PER_SECOND = 12.5;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** How many seconds of a WAV are at `low` or louder. */
function secondsAtLeast(wav: Uint8Array, low: number): number {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let samples = 0;
  for (let offset = 44; offset < wav.byteLength; offset += 2) {
    if (Math.abs(view.getInt16(offset, true)) >= low * 32_767) samples += 1;
  }
  return samples / 16_000;
}

async function settle() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function setup(overrides: Partial<VoiceTalkLoopDeps> = {}) {
  let onFrame: ((frame: Float32Array) => void) | undefined;
  let onEnded: (() => void) | undefined;
  const close = vi.fn();
  const states: string[] = [];
  const deps = {
    openMicrophone: vi.fn(
      async (listener: (frame: Float32Array) => void, _signal?: AbortSignal, ended?: () => void) => {
        onFrame = listener;
        onEnded = ended;
        return { sampleRate: 16_000, close };
      },
    ),
    transcribe: vi.fn(async (_wav: Uint8Array, _signal: AbortSignal) => "what is on today"),
    sendTurn: vi.fn(
      async (_text: string, _signal: AbortSignal): Promise<VoiceTalkTurnOutcome> => ({
        kind: "reply",
        text: "Two meetings.",
      }),
    ),
    speak: vi.fn(async (_text: string, _signal: AbortSignal) => undefined),
    onChange: vi.fn((snapshot: { state: string; waitingForApproval: boolean }) => {
      states.push(snapshot.waitingForApproval ? `${snapshot.state}:approval` : snapshot.state);
    }),
    onError: vi.fn(),
    ...overrides,
  };
  const loop = createVoiceTalkLoop(deps);
  const hear = (level: number, seconds: number) => {
    for (let index = 0; index < Math.ceil(seconds * FRAMES_PER_SECOND); index += 1) {
      onFrame?.(new Float32Array(FRAME_SAMPLES).fill(level));
    }
  };
  const unplug = () => onEnded?.();
  /** Talk with the rise and fall of syllables, around `level`, over steady `noise`. */
  const talk = (level: number, noise: number, seconds: number) => {
    const syllables = [0.7, 1.1, 1.2, 1.1, 1.3, 1.2, 1.1, 1.2];
    for (let index = 0; index < Math.ceil(seconds * FRAMES_PER_SECOND); index += 1) {
      const spoken = level * syllables[index % syllables.length]!;
      onFrame?.(new Float32Array(FRAME_SAMPLES).fill(Math.hypot(spoken, noise)));
    }
  };
  /** Levels that wander between `low` and `high`, the same way on every run. */
  const uneven = (low: number, high: number, seconds: number) => {
    const steps = [0, 0.7, 0.3, 1, 0.5, 0.1, 0.9];
    for (let index = 0; index < Math.ceil(seconds * FRAMES_PER_SECOND); index += 1) {
      onFrame?.(new Float32Array(FRAME_SAMPLES).fill(low + (high - low) * steps[index % steps.length]!));
    }
  };
  return { loop, deps, close, states, hear, talk, uneven, unplug };
}

describe("voice talk loop", () => {
  it("turns speech into a Chat turn, speaks the reply, and listens again", async () => {
    const { loop, deps, states, hear } = setup();
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.sendTurn).toHaveBeenCalledWith("what is on today", expect.any(AbortSignal));
    expect(deps.speak).toHaveBeenCalledWith("Two meetings.", expect.any(AbortSignal));
    expect(states).toEqual(["listening", "transcribing", "thinking", "speaking", "listening"]);
  });

  it("keeps listening through a pause shorter than three seconds", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0.2, 1);
    hear(0, 2.5);
    hear(0.2, 1);
    hear(0, 2.5);
    await settle();
    expect(deps.transcribe).not.toHaveBeenCalled();
    hear(0, 0.6);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("sends a 16-bit mono WAV that includes the moment before speech was noticed", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0.001, 1);
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    const wav = deps.transcribe.mock.calls[0]![0];
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(wav.byteLength - 44);
    expect(view.getInt16(44, true)).toBe(Math.round(0.001 * 32_767));
  });

  it("ignores silence and a click too short to be speech", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0, 5);
    hear(0.5, 0.08);
    hear(0, 5);
    await settle();
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  it("ends a turn that never goes quiet", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0.2, 61);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("listens again without a turn when nothing was understood", async () => {
    const { loop, deps, states, hear } = setup({ transcribe: vi.fn(async () => "  ") });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.sendTurn).not.toHaveBeenCalled();
    expect(states).toEqual(["listening", "transcribing", "listening"]);
  });

  it("hears what was said while a noise was being transcribed", async () => {
    const noise = deferred<string>();
    const transcribe = vi
      .fn(async (_wav: Uint8Array) => "what is on today")
      .mockImplementationOnce(() => noise.promise);
    const { loop, deps, hear } = setup({ transcribe });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    hear(0.2, 1);
    noise.resolve("(upbeat music)");
    await settle();
    expect(deps.sendTurn).not.toHaveBeenCalled();
    hear(0, 3.1);
    await settle();
    expect(deps.sendTurn).toHaveBeenCalledTimes(1);
    expect(secondsAtLeast(transcribe.mock.calls[1]![0], 0.15)).toBeCloseTo(1, 0);
  });

  it("does not treat what was said over an understood turn as another one", async () => {
    const words = deferred<string>();
    const transcribe = vi.fn(async () => "again").mockImplementationOnce(() => words.promise);
    const { loop, deps, hear } = setup({ transcribe });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    hear(0.2, 1);
    words.resolve("what is on today");
    await settle();
    hear(0, 3.1);
    await settle();
    expect(deps.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("barge-in stops playback", async () => {
    let speechSignal: AbortSignal | undefined;
    const { loop, deps, hear } = setup({
      speak: vi.fn(
        (_text: string, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            speechSignal = signal;
            signal.addEventListener("abort", () => resolve());
          }),
      ),
    });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(loop.snapshot().state).toBe("speaking");
    hear(0.015, 1);
    expect(speechSignal?.aborted).toBe(false);
    hear(0.2, 0.5);
    expect(speechSignal?.aborted).toBe(true);
    expect(loop.snapshot().state).toBe("listening");
    hear(0, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
  });

  it("approval pauses the loop", async () => {
    const resolved = deferred<VoiceTalkTurnOutcome>();
    const { loop, deps, close, states, hear } = setup({
      sendTurn: vi.fn(async (): Promise<VoiceTalkTurnOutcome> => ({ kind: "approval", resolved: resolved.promise })),
    });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.speak).toHaveBeenLastCalledWith("This needs your approval in Chat.", expect.any(AbortSignal));
    expect(loop.snapshot()).toEqual({ state: "idle", waitingForApproval: true });
    expect(close).toHaveBeenCalledTimes(1);
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);

    resolved.resolve({ kind: "reply", text: "Sent." });
    await settle();
    expect(deps.speak).toHaveBeenLastCalledWith("Sent.", expect.any(AbortSignal));
    expect(deps.openMicrophone).toHaveBeenCalledTimes(2);
    expect(states.slice(-3)).toEqual(["idle:approval", "speaking", "listening"]);
    // The notice is read with the microphone off, so it is shown as waiting, not as an interruptible reply.
    expect(states).toContain("speaking:approval");
    expect(states.indexOf("speaking:approval")).toBeLessThan(states.indexOf("idle:approval"));
  });

  it("speaks the pause notice the turn asks for", async () => {
    const { loop, deps, hear } = setup({
      sendTurn: vi.fn(
        async (): Promise<VoiceTalkTurnOutcome> => ({
          kind: "approval",
          notice: "This needs your answer in Chat.",
          resolved: new Promise<VoiceTalkTurnOutcome>(() => undefined),
        }),
      ),
    });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.speak).toHaveBeenLastCalledWith("This needs your answer in Chat.", expect.any(AbortSignal));
  });

  it("stop releases the microphone and drops work in flight", async () => {
    const transcript = deferred<string>();
    const { loop, deps, close, hear } = setup({ transcribe: vi.fn(() => transcript.promise) });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    loop.stop();
    transcript.resolve("delete everything");
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(deps.sendTurn).not.toHaveBeenCalled();
    expect(loop.snapshot().state).toBe("idle");
  });

  it("releases a microphone that opens after stop", async () => {
    const opened = deferred<{ sampleRate: number; close: () => void }>();
    const close = vi.fn();
    const { loop } = setup({ openMicrophone: vi.fn(() => opened.promise) });
    const starting = loop.start();
    loop.stop();
    opened.resolve({ sampleRate: 16_000, close });
    await starting;
    expect(close).toHaveBeenCalledTimes(1);
    expect(loop.snapshot().state).toBe("idle");
  });

  it("stops and reports a failure", async () => {
    const failure = new Error("Transcription failed.");
    const { loop, deps, close, hear } = setup({ transcribe: vi.fn(async () => Promise.reject(failure)) });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.onError).toHaveBeenCalledWith(failure);
    expect(close).toHaveBeenCalledTimes(1);
    expect(loop.snapshot().state).toBe("idle");
  });

  it("reports a refused microphone and stays idle", async () => {
    const refused = new Error("Permission denied");
    const { loop, deps } = setup({ openMicrophone: vi.fn(async () => Promise.reject(refused)) });
    await loop.start();
    expect(deps.onError).toHaveBeenCalledWith(refused);
    expect(loop.snapshot().state).toBe("idle");
  });

  it("ends the turn on time over a steady fan", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0.002, 0.5);
    hear(0.08, 1);
    hear(0.012, 9);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
    hear(0.012, 6);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
    hear(0.08, 2);
    hear(0.012, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
  });

  it("still hears a talker over loud steady noise", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0.04, 9);
    await settle();
    deps.transcribe.mockClear();
    hear(0.08, 2);
    hear(0.04, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("does not let a single click hold a finished turn open", async () => {
    const { loop, deps, hear } = setup();
    await loop.start();
    hear(0.2, 1);
    hear(0, 1.5);
    hear(0.2, 0.08);
    hear(0, 1.5);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it.each(["(beep) (beep)", "[BLANK_AUDIO]"])("sends no turn for the sound label %s", async (label) => {
    const { loop, deps, states, hear } = setup({ transcribe: vi.fn(async () => label) });
    await loop.start();
    hear(0.2, 1);
    hear(0, 3.1);
    await settle();
    expect(deps.sendTurn).not.toHaveBeenCalled();
    expect(states).toEqual(["listening", "transcribing", "listening"]);
  });

  it("stops and says so when the microphone disconnects", async () => {
    const { loop, deps, close, unplug } = setup();
    await loop.start();
    unplug();
    expect(deps.onError).toHaveBeenCalledWith(new Error(VOICE_TALK_MICROPHONE_LOST_MESSAGE));
    expect(close).toHaveBeenCalledTimes(1);
    expect(loop.snapshot().state).toBe("idle");
  });

  it("ignores a microphone that ends after Talk stopped", async () => {
    const { loop, deps, unplug } = setup();
    await loop.start();
    loop.stop();
    unplug();
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it("does not cut off a quiet talker whose voice barely dips between words", async () => {
    const { loop, deps, hear, talk } = setup();
    await loop.start();
    talk(0.03, 0.006, 28);
    await settle();
    expect(deps.transcribe).not.toHaveBeenCalled();
    hear(0.006, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0.018, 0.022],
    [0.019, 0.021],
    [0.02, 0.02],
  ])("keeps soft speech at an even level, %f to %f, in one turn", async (low, high) => {
    const { loop, deps, hear, uneven } = setup();
    await loop.start();
    hear(0.001, 1);
    uneven(low, high, 10);
    await settle();
    expect(deps.transcribe).not.toHaveBeenCalled();
    hear(0.001, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0.018, 0.022, 0.4],
    [0.018, 0.022, 0.16],
    [0.02, 0.03, 0.24],
  ])("keeps long soft speech, %f to %f, in one turn when its pauses last only %f seconds", async (low, high, pause) => {
    const { loop, deps, hear, uneven } = setup();
    await loop.start();
    hear(0.001, 1);
    for (let breath = 0; breath < 8; breath += 1) {
      uneven(low, high, 5 - pause);
      hear(0.001, pause);
    }
    await settle();
    expect(deps.transcribe).not.toHaveBeenCalled();
    hear(0.001, 3.1);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("closes a finished turn in the end when the talker paused before a fan as loud as they are", async () => {
    const { loop, deps, hear, uneven } = setup();
    await loop.start();
    hear(0.001, 1);
    uneven(0.02, 0.03, 4.6);
    hear(0.001, 0.4);
    uneven(0.02, 0.03, 1);
    uneven(0.02, 0.03, 20);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["quieter than the talker", 0.08, 0.02, 0.03],
    ["louder than the talker", 0.014, 0.03, 0.04],
  ])("closes a finished turn soon after an uneven fan starts, %s", async (_name, level, low, high) => {
    const { loop, deps, hear, talk, uneven } = setup();
    await loop.start();
    hear(0.001, 1);
    talk(level, 0, 2);
    uneven(low, high, 9);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("closes a finished turn in the end when a fan starts that is as loud as the talker", async () => {
    const { loop, deps, hear, uneven } = setup();
    await loop.start();
    hear(0.001, 1);
    uneven(0.02, 0.03, 2);
    uneven(0.02, 0.03, 20);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("does not wait on an uneven fan that was running before Talk started", async () => {
    const { loop, deps, talk, uneven } = setup();
    await loop.start();
    uneven(0.02, 0.03, 0.4);
    talk(0.1, 0.025, 2);
    uneven(0.02, 0.03, 5);
    await settle();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });

  it("hears what is said over a fan that was already running", async () => {
    const transcribe = vi.fn(async () => "what is on today").mockImplementationOnce(async () => "(drum roll)");
    const { loop, deps, hear, talk } = setup({ transcribe });
    await loop.start();
    hear(0.03, 6);
    await settle();
    expect(deps.sendTurn).not.toHaveBeenCalled();
    talk(0.2, 0.03, 2);
    hear(0.03, 3.1);
    await settle();
    expect(deps.sendTurn).toHaveBeenCalledTimes(1);
  });

  it("keeps what was said before a fan started", async () => {
    const { loop, deps, hear, talk } = setup();
    await loop.start();
    hear(0, 1);
    talk(0.022, 0, 2);
    hear(0.04, 9);
    await settle();
    // The talk is the only part between silence and the fan's level.
    const wav = deps.transcribe.mock.calls[0]![0];
    expect(secondsAtLeast(wav, 0.01) - secondsAtLeast(wav, 0.035)).toBeCloseTo(2, 0);
  });
});
