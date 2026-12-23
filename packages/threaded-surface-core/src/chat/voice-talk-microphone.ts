import { VOICE_TALK_MICROPHONE_LOST_MESSAGE, type VoiceTalkMicrophone } from "./voice-talk-loop";

/** Served from Mission Control's own origin; see apps/mission-control-next/public/voice-capture-worklet.js. */
export const VOICE_CAPTURE_WORKLET_URL = "/voice-capture-worklet.js";
const WORKLET_NAME = "goatcitadel-voice-capture";
const CAPTURE_SAMPLE_RATE = 16_000;

/** Browser permission names that mean the operator or a policy refused the microphone. */
const BLOCKED_ERRORS = new Set(["NotAllowedError", "SecurityError", "PermissionDeniedError"]);

export function isVoiceTalkMicrophoneBlocked(error: unknown): boolean {
  return error instanceof Error && BLOCKED_ERRORS.has(error.name);
}

function stoppedError(): Error {
  const error = new Error("Talking stopped.");
  error.name = "AbortError";
  return error;
}

/**
 * Opens the microphone for talk mode and forwards 16 kHz frames of 1,280 samples. When `signal` aborts during setup,
 * the device is released at once rather than when setup settles. `onEnded` reports a device that went away on its own,
 * such as an unplugged headset; closing the microphone does not report it.
 */
export async function openVoiceTalkMicrophone(
  onFrame: (frame: Float32Array) => void,
  signal?: AbortSignal,
  onEnded?: () => void,
): Promise<VoiceTalkMicrophone> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.mediaDevices?.getUserMedia !== "function" ||
    typeof AudioContext === "undefined" ||
    typeof AudioWorkletNode === "undefined"
  ) {
    throw new Error("This browser can't use the microphone for talking.");
  }
  if (signal?.aborted) throw stoppedError();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  const stopTracks = () => {
    for (const track of stream.getTracks()) track.stop();
  };
  // Any failure while building the audio graph must release the microphone, or it stays on with nothing to close it.
  let context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode;
  let node: AudioWorkletNode;
  signal?.addEventListener("abort", stopTracks, { once: true });
  try {
    if (signal?.aborted) throw stoppedError();
    context = new AudioContext();
    await context.audioWorklet.addModule(VOICE_CAPTURE_WORKLET_URL);
    if (signal?.aborted) throw stoppedError();
    source = context.createMediaStreamSource(stream);
    // No outputs: the node is a sink, so nothing captured is played back.
    node = new AudioWorkletNode(context, WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 0 });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
    source.connect(node);
    if (stream.getTracks().some((track) => track.readyState === "ended")) {
      throw new Error(VOICE_TALK_MICROPHONE_LOST_MESSAGE);
    }
  } catch (error) {
    stopTracks();
    void context?.close().catch(() => undefined);
    throw error;
  } finally {
    signal?.removeEventListener("abort", stopTracks);
  }
  const openContext = context;
  const reportEnded = () => onEnded?.();
  for (const track of stream.getTracks()) track.addEventListener("ended", reportEnded);
  return {
    sampleRate: CAPTURE_SAMPLE_RATE,
    close: () => {
      node.port.onmessage = null;
      source.disconnect();
      for (const track of stream.getTracks()) track.removeEventListener("ended", reportEnded);
      stopTracks();
      void openContext.close().catch(() => undefined);
    },
  };
}
