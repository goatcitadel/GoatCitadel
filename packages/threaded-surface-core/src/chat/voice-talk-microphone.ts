import type { VoiceTalkMicrophone } from "./voice-talk-loop";

/** Served from Mission Control's own origin; see apps/mission-control-next/public/voice-capture-worklet.js. */
export const VOICE_CAPTURE_WORKLET_URL = "/voice-capture-worklet.js";
const WORKLET_NAME = "goatcitadel-voice-capture";
const CAPTURE_SAMPLE_RATE = 16_000;

/** Browser permission names that mean the operator or a policy refused the microphone. */
const BLOCKED_ERRORS = new Set(["NotAllowedError", "SecurityError", "PermissionDeniedError"]);

export function isVoiceTalkMicrophoneBlocked(error: unknown): boolean {
  return error instanceof Error && BLOCKED_ERRORS.has(error.name);
}

/** Opens the microphone for talk mode and forwards 16 kHz frames of 1,280 samples. */
export async function openVoiceTalkMicrophone(onFrame: (frame: Float32Array) => void): Promise<VoiceTalkMicrophone> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.mediaDevices?.getUserMedia !== "function" ||
    typeof AudioContext === "undefined" ||
    typeof AudioWorkletNode === "undefined"
  ) {
    throw new Error("This browser can't use the microphone for talking.");
  }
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
  try {
    context = new AudioContext();
    await context.audioWorklet.addModule(VOICE_CAPTURE_WORKLET_URL);
    source = context.createMediaStreamSource(stream);
    // No outputs: the node is a sink, so nothing captured is played back.
    node = new AudioWorkletNode(context, WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 0 });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
    source.connect(node);
  } catch (error) {
    stopTracks();
    void context?.close().catch(() => undefined);
    throw error;
  }
  const openContext = context;
  return {
    sampleRate: CAPTURE_SAMPLE_RATE,
    close: () => {
      node.port.onmessage = null;
      source.disconnect();
      stopTracks();
      void openContext.close().catch(() => undefined);
    },
  };
}
