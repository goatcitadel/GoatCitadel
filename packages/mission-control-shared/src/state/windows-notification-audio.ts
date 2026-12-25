import type { OperatorAttentionSoundCue, OperatorAttentionSoundMode } from "./operator-attention";

interface AudioHost {
  postMessage(message: object): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

let readyHost: AudioHost | undefined;

// Older WebView2 hosts also expose postMessage. Keep browser playback until the host opts in.
export function connectWindowsNotificationAudio(mode: OperatorAttentionSoundMode, onlyWhenUnfocused: boolean) {
  if (typeof window === "undefined") return;
  const host = (window as Window & { chrome?: { webview?: AudioHost } }).chrome?.webview;
  if (!host) return;
  const receive = (event: MessageEvent) => {
    if (event.data?.type === "goatcitadel.audio.ready") readyHost = host;
  };
  try {
    host.addEventListener("message", receive);
    host.postMessage({ type: "goatcitadel.audio.preferences", mode, onlyWhenUnfocused });
  } catch {
    host.removeEventListener?.("message", receive);
    return;
  }
  return () => {
    host.removeEventListener("message", receive);
    if (readyHost === host) readyHost = undefined;
  };
}

export function playWindowsNotificationAudio(cue: OperatorAttentionSoundCue): boolean {
  if (!readyHost) return false;
  try {
    readyHost.postMessage({ type: "goatcitadel.audio.play", cue });
    return true;
  } catch {
    return false;
  }
}
