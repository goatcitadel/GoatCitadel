import { useCallback, useEffect, useRef, useState } from "react";
import { transcribeVoice } from "@goatcitadel/mission-control-shared/api/client";
import {
  startVoiceTalkSession,
  stopVoiceTalkSession,
  synthesizeVoice,
  updateVoiceTalkSessionState,
} from "@goatcitadel/mission-control-shared/api/voice";
import { createVoiceTalkLoop, type VoiceTalkLoop, type VoiceTalkLoopSnapshot } from "./voice-talk-loop";
import { isVoiceTalkMicrophoneBlocked, openVoiceTalkMicrophone } from "./voice-talk-microphone";
import { createReplySpeaker, playSynthesizedAudio, speakWithBrowserVoice } from "./voice-talk-speech";
import {
  claimVoiceTalkSession,
  isVoiceTalkSessionStopped,
  VOICE_TALK_ENDED_ELSEWHERE_MESSAGE,
  VOICE_TALK_HEARTBEAT_MS,
  VOICE_TALK_IN_USE_MESSAGE,
  VOICE_TALK_UNCHECKED_MESSAGE,
} from "./voice-talk-session";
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
  /** The conversation this talk belongs to; null until the first send creates one. */
  chatSessionId: string | null;
  loopState: VoiceTalkLoopSnapshot["state"];
  heartbeat?: ReturnType<typeof setInterval>;
  /** Which press of Talk started this run; a later press makes this run's late cleanup silent. */
  generation: number;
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

/** True once the operator has started a newer Talk than this one, even if that newer Talk has already ended. */
function isSuperseded(latestGeneration: { current: number }, running: Running): boolean {
  return latestGeneration.current !== running.generation;
}

const speaker = createReplySpeaker({
  synthesize: (text, signal) => synthesizeVoice({ text }, signal),
  play: playSynthesizedAudio,
  speakWithBrowser: speakWithBrowserVoice,
});

/** Hands-free talk in Chat: listen, transcribe, send an ordinary Chat turn, speak the reply. */
export function useVoiceTalkLoop(input: VoiceTalkLoopInput) {
  const [strip, setStrip] = useState<VoiceTalkStripState | null>(null);
  const [busy, setBusy] = useState(false);
  const runningRef = useRef<Running | null>(null);
  const generationRef = useRef(0);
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
    if (running.heartbeat) clearInterval(running.heartbeat);
    if (runningRef.current === running) {
      runningRef.current = null;
      setStrip(null);
    }
    if (running.talkSessionId) {
      // A reload straight after a stop must not cancel it, or the next page is told Talk is on in another tab.
      await stopVoiceTalkSession(running.talkSessionId, { keepalive: true }).catch(() => undefined);
    }
    await inputRef.current.refreshVoiceState();
  }, []);

  const start = useCallback(async () => {
    const send = inputRef.current.sendVoiceText;
    if (runningRef.current || !send) return;
    setBusy(true);
    inputRef.current.setError(null);
    setStrip(null);
    const running: Running = {
      loop: undefined as unknown as VoiceTalkLoop,
      chatSessionId: inputRef.current.selectedSessionId,
      loopState: "idle",
      generation: ++generationRef.current,
      stopped: false,
    };
    // The row mirrors the loop for Ops and other pages; a write refused because the session was stopped ends Talk here.
    const recordState = () => {
      if (!running.talkSessionId || running.stopped) return;
      void updateVoiceTalkSessionState(running.talkSessionId, running.loopState).catch((error: unknown) => {
        if (!isVoiceTalkSessionStopped(error) || running.stopped) return;
        running.talkSessionId = undefined;
        void finish(running).then(() => {
          if (!isSuperseded(generationRef, running)) inputRef.current.setError(VOICE_TALK_ENDED_ELSEWHERE_MESSAGE);
        });
      });
    };
    running.loop = createVoiceTalkLoop({
      openMicrophone: openVoiceTalkMicrophone,
      transcribe: async (wav) => (await transcribeVoice({ bytesBase64: toBase64(wav), mimeType: "audio/wav" })).text,
      sendTurn: (text, signal) => watcherRef.current.sendTurn(send, text, signal),
      speak: (text, signal) => speaker.speak(text, signal),
      onChange: (snapshot) => {
        if (running.stopped) return;
        setStrip(stripState(snapshot));
        running.loopState = snapshot.state;
        recordState();
      },
      onError: (error) => {
        const blocked = isVoiceTalkMicrophoneBlocked(error);
        void finish(running).then(() => {
          // Cleanup can finish after the operator has already started Talk again; that newer Talk keeps its strip.
          if (isSuperseded(generationRef, running)) return;
          setStrip(blocked ? "blocked" : null);
          if (!blocked) inputRef.current.setError((error as Error).message);
        });
      },
    });
    runningRef.current = running;
    try {
      const claim = await claimVoiceTalkSession();
      if (claim !== "free") {
        runningRef.current = null;
        running.stopped = true;
        inputRef.current.setError(claim === "in_use" ? VOICE_TALK_IN_USE_MESSAGE : VOICE_TALK_UNCHECKED_MESSAGE);
        return;
      }
      const session = await startVoiceTalkSession({
        mode: "push_to_talk",
        sessionId: inputRef.current.selectedSessionId ?? undefined,
      });
      if (running.stopped) {
        await stopVoiceTalkSession(session.talkSessionId, { keepalive: true }).catch(() => undefined);
        return;
      }
      running.talkSessionId = session.talkSessionId;
      running.heartbeat = setInterval(recordState, VOICE_TALK_HEARTBEAT_MS);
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

  // Talking belongs to one conversation. Switching conversations ends it, but the conversation that Talk's own
  // first message creates is the same one, so Talk adopts it and keeps going.
  useEffect(() => {
    const running = runningRef.current;
    if (!running || running.chatSessionId === input.selectedSessionId) return;
    if (running.chatSessionId === null && input.selectedSessionId) {
      running.chatSessionId = input.selectedSessionId;
      return;
    }
    void finish(running);
  }, [input.selectedSessionId, finish]);

  // Leaving Chat ends Talk; closing or reloading the page ends its Gateway session so the next page can start one.
  useEffect(() => {
    const onPageHide = () => {
      const talkSessionId = runningRef.current?.talkSessionId;
      if (talkSessionId) void stopVoiceTalkSession(talkSessionId, { keepalive: true }).catch(() => undefined);
    };
    const target = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
    target?.addEventListener("pagehide", onPageHide);
    return () => {
      target?.removeEventListener("pagehide", onPageHide);
      const running = runningRef.current;
      if (running) void finish(running);
    };
  }, [finish]);

  return {
    talkStrip: strip,
    talkActive: strip !== null && strip !== "blocked",
    talkBusy: busy,
    toggleTalk: toggle,
    stopTalk: stop,
  };
}
