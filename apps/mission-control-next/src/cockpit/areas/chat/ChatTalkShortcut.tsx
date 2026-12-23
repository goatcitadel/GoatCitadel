import { useEffect, useRef, useState } from "react";

import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";

const MESSAGE_TYPE = "goatcitadel.host.talk";
/** Posted when the window hides to the tray (voice-pause-while-hidden.ts). */
const HOST_VISIBILITY_MESSAGE = "goatcitadel.host.visibility";
/** Voice readiness is checked on the first press. A press never starts Talk later than this. */
export const TALK_START_WAIT_MS = 10_000;

export interface TalkShortcutHost {
  postMessage: (message: unknown) => void;
  addEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
  removeEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
}

export type ChatTalkShortcutProps = Pick<
  MissionThreadedActiveSessionSurfaceProps,
  | "voiceTalkLoopEnabled"
  | "voiceTalkActive"
  | "voiceInputAvailable"
  | "voiceBusy"
  | "liveVoiceActive"
  | "voiceUnavailableReason"
  | "onToggleVoiceTalk"
  | "onStopVoiceTalk"
  | "onMediaControlsOpenChange"
> & {
  host: TalkShortcutHost;
  /** False where Chat's own Talk button is disabled or not shown. */
  allowed: boolean;
  /** A press belongs to the conversation that was open. */
  sessionId?: string;
};

function whyNot(props: ChatTalkShortcutProps): string {
  if (!props.allowed) return "Talk can't start in this conversation right now.";
  if (!props.voiceTalkLoopEnabled) return "Hands-free talk is off. Turn it on in Settings › Advanced › Features.";
  return `Talk didn't start. ${props.voiceUnavailableReason ?? "Try again."}`;
}

/**
 * Presses Chat's Talk button for the desktop app's shortcut key and tray item. It lives beside the conversation, not in
 * the message box, because Talk keeps running while the build editor hides the box and must still be stoppable.
 */
export function ChatTalkShortcut(props: ChatTalkShortcutProps) {
  const { host, sessionId } = props;
  /** The conversation a waiting press was made in. A press counts only there. */
  const [pressedIn, setPressedIn] = useState<{ sessionId: string | undefined } | null>(null);
  const wanted = pressedIn !== null && pressedIn.sessionId === sessionId;
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const onToggle = () => {
      const now = latest.current;
      setNotice(null);
      if (wantedRef.current) {
        setPressedIn(null);
      } else if (now.liveVoiceActive) {
        setNotice("Live voice is using the microphone. Stop it, then start Talk.");
      } else if (now.voiceTalkActive || now.voiceBusy) {
        now.onStopVoiceTalk?.();
      } else {
        now.onMediaControlsOpenChange?.(true);
        setPressedIn({ sessionId: now.sessionId });
      }
    };
    const onStop = () => {
      setPressedIn(null);
      latest.current.onStopVoiceTalk?.();
    };
    // The operator moved to another program. That drops a waiting press, but Talk that is on keeps going.
    const onCancel = () => {
      if (!wantedRef.current) return;
      setPressedIn(null);
      host.postMessage({ type: MESSAGE_TYPE, version: 1, action: "dropped" });
    };
    const listener = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; version?: unknown; action?: unknown; hidden?: unknown } | null;
      if (data?.type === HOST_VISIBILITY_MESSAGE && data.hidden === true) setPressedIn(null);
      if (data?.type !== MESSAGE_TYPE || data.version !== 1) return;
      if (data.action === "toggle") onToggle();
      else if (data.action === "stop") onStop();
      else if (data.action === "cancel") onCancel();
    };
    host.addEventListener("message", listener);
    host.postMessage({ type: MESSAGE_TYPE, version: 1, action: "ready" });
    return () => {
      host.removeEventListener("message", listener);
      host.postMessage({ type: MESSAGE_TYPE, version: 1, action: "gone" });
    };
  }, [host]);

  useEffect(() => () => setPressedIn(null), [sessionId]);

  const startable = Boolean(
    props.allowed && props.voiceTalkLoopEnabled && props.voiceInputAvailable && !props.voiceBusy,
  );
  useEffect(() => {
    if (!wanted || !startable) return;
    setPressedIn(null);
    if (!latest.current.voiceTalkActive) latest.current.onToggleVoiceTalk?.();
  }, [wanted, startable]);

  useEffect(() => {
    if (!wanted) return undefined;
    const timer = setTimeout(() => {
      setPressedIn(null);
      setNotice(whyNot(latest.current));
    }, TALK_START_WAIT_MS);
    return () => clearTimeout(timer);
  }, [wanted]);

  return notice ? (
    <div role="status" className="border-b border-line-subtle bg-sunken px-3 py-2 text-sm text-fg-secondary">
      {notice}
    </div>
  ) : null;
}
