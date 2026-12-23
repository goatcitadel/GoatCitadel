import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isVoiceTalkMicrophoneBlocked,
  openVoiceTalkMicrophone,
  VOICE_CAPTURE_WORKLET_URL,
} from "./voice-talk-microphone";

function installFakeAudio(
  options: { getUserMedia?: () => Promise<unknown>; contextFails?: boolean; nodeFails?: boolean } = {},
) {
  const failures = options;
  const track = Object.assign(new EventTarget(), { stop: vi.fn(), readyState: "live" });
  const stream = { getTracks: () => [track] };
  const getUserMedia = vi.fn(options.getUserMedia ?? (async () => stream));
  const addModule = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const nodes: Array<{ port: { onmessage: ((event: { data: Float32Array }) => void) | null } }> = [];
  class FakeAudioContext {
    constructor() {
      if (options.contextFails) throw new Error("no audio device");
    }
    audioWorklet = { addModule };
    close = close;
    createMediaStreamSource = vi.fn(() => source);
  }
  class FakeAudioWorkletNode {
    port = { onmessage: null as ((event: { data: Float32Array }) => void) | null };
    constructor(
      readonly context: unknown,
      readonly name: string,
      readonly options: unknown,
    ) {
      if (failures.nodeFails) throw new Error("worklet node refused");
      nodes.push(this);
    }
  }
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  return { track, getUserMedia, addModule, close, source, nodes };
}

describe("voice talk microphone", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("captures with echo cancellation and forwards 16 kHz frames from the worklet", async () => {
    const fake = installFakeAudio();
    const frames: Float32Array[] = [];
    const microphone = await openVoiceTalkMicrophone((frame) => frames.push(frame));

    expect(fake.getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({ echoCancellation: true, noiseSuppression: true, channelCount: 1 }),
    });
    expect(fake.addModule).toHaveBeenCalledWith(VOICE_CAPTURE_WORKLET_URL);
    expect(microphone.sampleRate).toBe(16_000);
    fake.nodes[0]?.port.onmessage?.({ data: new Float32Array(1_280) });
    expect(frames).toHaveLength(1);
  });

  it.each([
    ["the audio context cannot be created", { contextFails: true }],
    ["the capture node cannot be created", { nodeFails: true }],
  ])("releases the microphone when %s", async (_case, failure) => {
    const fake = installFakeAudio(failure);
    await expect(openVoiceTalkMicrophone(() => undefined)).rejects.toThrow();
    expect(fake.track.stop).toHaveBeenCalled();
  });

  it("releases the device at once when Talk stops while the capture code is still loading", async () => {
    const fake = installFakeAudio();
    let finishLoading!: () => void;
    fake.addModule.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishLoading = () => resolve(undefined);
        }),
    );
    const controller = new AbortController();
    const opening = openVoiceTalkMicrophone(() => undefined, controller.signal);
    await vi.waitFor(() => expect(fake.addModule).toHaveBeenCalled());
    controller.abort();
    expect(fake.track.stop).toHaveBeenCalled();
    finishLoading();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.close).toHaveBeenCalled();
  });

  it("never opens the device when Talk already stopped", async () => {
    const fake = installFakeAudio();
    const controller = new AbortController();
    controller.abort();
    await expect(openVoiceTalkMicrophone(() => undefined, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fake.getUserMedia).not.toHaveBeenCalled();
  });

  it("releases the device and the audio graph when closed", async () => {
    const fake = installFakeAudio();
    const microphone = await openVoiceTalkMicrophone(() => undefined);
    microphone.close();
    expect(fake.track.stop).toHaveBeenCalled();
    expect(fake.source.disconnect).toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalled();
    expect(fake.nodes[0]?.port.onmessage).toBeNull();
  });

  it("reports a device that disconnects, but not once it is closed", async () => {
    const fake = installFakeAudio();
    const ended = vi.fn();
    const microphone = await openVoiceTalkMicrophone(() => undefined, undefined, ended);
    fake.track.dispatchEvent(new Event("ended"));
    expect(ended).toHaveBeenCalledTimes(1);
    microphone.close();
    fake.track.dispatchEvent(new Event("ended"));
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("fails to open when the device disconnects during setup", async () => {
    const fake = installFakeAudio();
    fake.addModule.mockImplementationOnce(async () => {
      fake.track.readyState = "ended";
      return undefined;
    });
    await expect(openVoiceTalkMicrophone(() => undefined)).rejects.toThrow(/disconnected/i);
    expect(fake.close).toHaveBeenCalled();
  });

  it("releases the device when the capture code fails to load", async () => {
    const fake = installFakeAudio();
    fake.addModule.mockRejectedValueOnce(new Error("blocked"));
    await expect(openVoiceTalkMicrophone(() => undefined)).rejects.toThrow("blocked");
    expect(fake.track.stop).toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalled();
  });

  it("reports a microphone the browser blocked", async () => {
    installFakeAudio({
      getUserMedia: async () => {
        throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
      },
    });
    const failure = await openVoiceTalkMicrophone(() => undefined).catch((error: unknown) => error);
    expect(isVoiceTalkMicrophoneBlocked(failure)).toBe(true);
  });

  it("explains a browser without microphone support", async () => {
    vi.stubGlobal("navigator", {});
    await expect(openVoiceTalkMicrophone(() => undefined)).rejects.toThrow(/microphone/i);
  });
});
