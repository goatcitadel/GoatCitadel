import { stopRealtimeVoiceSession } from "@goatcitadel/mission-control-shared/api/client";
import { createLiveVoiceConsult } from "./live-voice-consult.js";
import {
  startBrowserRealtimeVoice,
  type LiveVoiceConnection,
  type LiveVoiceUiState,
} from "./multimodal-live-voice-start.js";
import type { VoiceTalkTurnOutcome } from "./voice-talk-loop.js";

type RealtimeVoiceInput = {
  sessionId: string | null;
  workspaceId?: string;
  isStartCurrent: () => boolean;
  isAuthorityCurrent: () => boolean;
  setState: (state: LiveVoiceUiState) => void;
  /** Runs a spoken request as an ordinary Chat turn; without it the voice's consult tool reports an error. */
  runConsultTurn?: (request: string, signal: AbortSignal) => Promise<VoiceTalkTurnOutcome>;
};

const CONSULT_UNAVAILABLE = "Chat can't take spoken requests here. Ask the user to type it in Chat.";

/** Owns a single explicit voice action. Resources acquired after cancellation are retired by start. */
export function createRealtimeVoiceOperation(input: RealtimeVoiceInput) {
  let stopped = false;
  let stream: MediaStream | undefined;
  let connection: LiveVoiceConnection | undefined;
  let voiceSessionId: string | undefined;
  let sessionRetired = false;
  let consult: ReturnType<typeof createLiveVoiceConsult> | undefined;

  function disposeLocalResources() {
    consult?.stop();
    consult = undefined;
    const ownedConnection = connection;
    const ownedStream = stream;
    connection = undefined;
    stream = undefined;
    for (const dispose of [
      () => ownedConnection?.dataChannel.close(),
      () => ownedConnection?.peerConnection.close(),
      ...(ownedStream?.getTracks() ?? []).map((track) => () => track.stop()),
      () => {
        if (ownedConnection) ownedConnection.audioElement.srcObject = null;
      },
      () => ownedConnection?.audioElement.remove(),
    ]) {
      try {
        dispose();
      } catch {
        // Continue cleanup of the other owned resources if one device or browser operation fails.
      }
    }
  }

  async function stop() {
    stopped = true;
    disposeLocalResources();
    if (!voiceSessionId || sessionRetired || !input.isAuthorityCurrent()) return;
    sessionRetired = true;
    await stopRealtimeVoiceSession(voiceSessionId);
  }

  function abortIfCanceled() {
    if (stopped || !input.isStartCurrent()) {
      throw new DOMException("OpenAI Realtime voice start was canceled.", "AbortError");
    }
  }

  async function start() {
    try {
      await startBrowserRealtimeVoice({
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        abortIfCanceled,
        setLiveVoiceState: (state) => {
          if (!stopped && input.isAuthorityCurrent()) input.setState(state);
        },
        onVoiceSessionCreated: (id) => {
          voiceSessionId = id;
        },
        onMediaStreamCreated: (mediaStream) => {
          stream = mediaStream;
        },
        onConnectionCreated: (liveConnection) => {
          connection = liveConnection;
          consult = createLiveVoiceConsult({
            sendEvent: (event) => {
              if (liveConnection.dataChannel.readyState === "open")
                liveConnection.dataChannel.send(JSON.stringify(event));
            },
            runTurn: input.runConsultTurn ?? (async () => Promise.reject(new Error(CONSULT_UNAVAILABLE))),
          });
        },
        onServerEvent: (event) => {
          if (!stopped && input.isAuthorityCurrent()) consult?.handleEvent(event);
        },
      });
      abortIfCanceled();
    } catch (error) {
      await stop().catch(() => undefined);
      throw error;
    }
  }

  function setMuted(muted: boolean): boolean {
    if (!connection || stopped || !input.isAuthorityCurrent()) return false;
    for (const track of connection.mediaStream.getAudioTracks()) track.enabled = !muted;
    return true;
  }

  return { start, stop, setMuted };
}
