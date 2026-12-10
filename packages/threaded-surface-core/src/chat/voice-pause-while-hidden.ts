import { useEffect, useRef } from "react";

/** Posted by the Windows desktop app when its window hides to the tray (`hidden: true`) or comes back. */
export const HOST_VISIBILITY_MESSAGE = "goatcitadel.host.visibility";

export const VOICE_PAUSED_WHILE_HIDDEN = "Voice paused while GoatCitadel is hidden. Start it again when you're back.";

interface HostWebView {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

function hostWebView(): HostWebView | undefined {
  if (typeof window === "undefined") return undefined;
  const webview = (window as Window & { chrome?: { webview?: Partial<HostWebView> } }).chrome?.webview;
  return typeof webview?.addEventListener === "function" && typeof webview.removeEventListener === "function"
    ? (webview as HostWebView)
    : undefined;
}

/** Calls `onHidden` each time the desktop app hides its window. A no-op outside the desktop app. */
export function subscribeHostHidden(onHidden: () => void): () => void {
  const webview = hostWebView();
  if (!webview) return () => undefined;
  const listener = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; hidden?: unknown } | null;
    if (data?.type === HOST_VISIBILITY_MESSAGE && data.hidden === true) onHidden();
  };
  webview.addEventListener("message", listener);
  return () => webview.removeEventListener("message", listener);
}

/**
 * A hidden desktop window keeps its microphone open, and nothing on screen would show it. While voice is running,
 * hiding the window pauses it; the caller stops capture and leaves a visible notice for when the window comes back.
 */
export function useVoicePauseWhileHidden(active: boolean, onHidden: () => void): void {
  const onHiddenRef = useRef(onHidden);
  onHiddenRef.current = onHidden;
  useEffect(() => {
    if (!active) return undefined;
    return subscribeHostHidden(() => onHiddenRef.current());
  }, [active]);
}
