import { useCallback, useEffect, useRef, useState } from "react";
import { fetchVoiceStatus, transcribeVoice } from "@goatcitadel/mission-control-shared/api/client";
import {
  startVoiceTalkSession,
  stopVoiceTalkSession,
  synthesizeVoice,
  updateVoiceTalkSessionState,
} from "@goatcitadel/mission-control-shared/api/voice";
import { createVoiceTalkLoop, type VoiceTalkLoop, type VoiceTalkLoopSnapshot } from "./voice-talk-loop";
import { isVoiceTalkMicrophoneBlocked, openVoiceTalkMicrophone } from "./voice-talk-microphone";
import { createReplySpeaker, playSynthesizedAudio, speakWithBrowserVoice } from "./voice-talk-speech";
import { createVoiceTalkTurnWatcher, type VoiceTalkObservedTurn } from "./voice-talk-turns";

/** What the talk strip above the message box shows. */
export type VoiceTalkStripState = "listening" | "transcribing" | "thinking" | "speaking" | "waiting" | "blocked";

export interface VoiceTalkLoopInput {
  selectedSessionId: string | null;
  latestTurn?: VoiceTalkObservedTurn | null;
  /** Sends text through the composer's own send path, so the turn is an ordinary governed Chat turn. */
  sendVoiceText?: (text: string) => Promise<void>;
  setError: (value: string | null) => void;
  refreshVoiceState: () => Promise<void>;
}

interface Running {
  loop: VoiceTalkLoop;
  talkSessionId?: string;
  stopped: boolean;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function stripState(snapshot: VoiceTalkLoopSnapshot): VoiceTalkStripState | null {
  if (snapshot.waitingForApproval) return "waiting";
  return snapshot.state === "idle" ? null : snapshot.state;
}

/**
 * The Gateway runs one talk session at a time, and a page that is reloaded or closed cannot end its own. When this
 * page is not talking, a session still running is left over, so pressing Talk ends it rather than failing.
 */
async function endLeftOverTalkSession(): Promise<void> {
  const leftOver = (await fetchVoiceStatus().catch(() => undefined))?.talk?.activeSessionId;
  if (leftOver) await stopVoiceTalkSession(leftOver).catch(() => undefined);
}

const speaker = createReplySpeaker({
  synthesize: (text) => synthesizeVoice({ text }),
  play: playSynthesizedAudio,
  speakWithBrowser: speakWithBrowserVoice,
});

/** Hands-free talk in Chat: listen, transcribe, send an ordinary Chat turn, speak the reply. */
export function useVoiceTalkLoop(input: VoiceTalkLoopInput) {
  const [strip, setStrip] = useState<VoiceTalkStripState | null>(null);
  const [busy, setBusy] = useState(false);
  const runningRef = useRef<Running | null>(null);
  const watcherRef = useRef(createVoiceTalkTurnWatcher());
  const inputRef = useRef(input);
  inputRef.current = input;

  useEffect(() => {
    watcherRef.current.observe(input.latestTurn ?? null);
  }, [input.latestTurn]);

  const finish = useCallback(async (running: Running) => {
    if (running.stopped) return;
    running.stopped = true;
    running.loop.stop();
    if (runningRef.current === running) runningRef.current = null;
    if (running.talkSessionId) {
      await stopVoiceTalkSession(running.talkSessionId).catch(() => undefined);
    }
    await inputRef.current.refreshVoiceState();
  }, []);

  const start = useCallback(async () => {
    const send = inputRef.current.sendVoiceText;
    if (runningRef.current || !send) return;
    setBusy(true);
    inputRef.current.setError(null);
    setStrip(null);
    const running: Running = { loop: undefined as unknown as VoiceTalkLoop, stopped: false };
    running.loop = createVoiceTalkLoop({
      openMicrophone: openVoiceTalkMicrophone,
      transcribe: async (wav) => (await transcribeVoice({ bytesBase64: toBase64(wav), mimeType: "audio/wav" })).text,
      sendTurn: (text, signal) => watcherRef.current.sendTurn(send, text, signal),
      speak: (text, signal) => speaker.speak(text, signal),
      onChange: (snapshot) => {
        if (running.stopped) return;
        setStrip(stripState(snapshot));
        if (running.talkSessionId) {
          // The row mirrors the loop for Ops and history; a failed write must not end the conversation.
          void updateVoiceTalkSessionState(running.talkSessionId, snapshot.state).catch(() => undefined);
        }
      },
      onError: (error) => {
        const blocked = isVoiceTalkMicrophoneBlocked(error);
        void finish(running).then(() => {
          setStrip(blocked ? "blocked" : null);
          if (!blocked) inputRef.current.setError((error as Error).message);
        });
      },
    });
    runningRef.current = running;
    try {
      await endLeftOverTalkSession();
      const session = await startVoiceTalkSession({
        mode: "push_to_talk",
        sessionId: inputRef.current.selectedSessionId ?? undefined,
      });
      if (running.stopped) {
        await stopVoiceTalkSession(session.talkSessionId).catch(() => undefined);
        return;
      }
      running.talkSessionId = session.talkSessionId;
      await running.loop.start();
      await inputRef.current.refreshVoiceState();
    } catch (error) {
      runningRef.current = null;
      running.stopped = true;
      inputRef.current.setError((error as Error).message);
      await inputRef.current.refreshVoiceState();
    } finally {
      setBusy(false);
    }
  }, [finish]);

  const stop = useCallback(async () => {
    const running = runningRef.current;
    setStrip(null);
    if (running) await finish(running);
  }, [finish]);

  const toggle = useCallback(async () => {
    if (runningRef.current) await stop();
    else await start();
  }, [start, stop]);

  // Talking belongs to one conversation; switching conversations or leaving Chat ends it.
  useEffect(() => {
    return () => {
      const running = runningRef.current;
      if (running) void finish(running);
    };
  }, [input.selectedSessionId, finish]);

  return {
    talkStrip: strip,
    talkActive: strip !== null && strip !== "blocked",
    talkBusy: busy,
    toggleTalk: toggle,
    stopTalk: stop,
  };
}
