import { useCallback, useEffect, useRef, useState } from "react";

const REQUEST = "goatcitadel.startup.request";
const STATUS = "goatcitadel.startup.status";
const REPLY_WAIT_MS = 10_000;

/** "blocked": on here, but turned off under Startup apps in Windows. */
export type StartWithWindowsState = "on" | "off" | "blocked";
type StartupAction = "status" | "on" | "off" | "open-windows-settings";

interface StartupHost {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

function startupHost(): StartupHost | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as Window & { chrome?: { webview?: StartupHost } }).chrome?.webview;
}

function readReply(data: unknown): { requestId: string; state?: StartWithWindowsState; error?: string } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { type, requestId, state, error } = data as Record<string, unknown>;
  if (type !== STATUS || typeof requestId !== "string") return undefined;
  return {
    requestId,
    ...(state === "on" || state === "off" || state === "blocked" ? { state } : {}),
    ...(typeof error === "string" ? { error } : {}),
  };
}

/**
 * Whether Windows starts the desktop app at sign-in. `state` stays undefined in a browser, in a source checkout and in an
 * older desktop app, because nothing answers there.
 */
export function useStartWithWindows() {
  const [state, setState] = useState<StartWithWindowsState>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const latest = useRef<{ requestId: string; timer?: number }>(undefined);

  const send = useCallback((action: StartupAction) => {
    const host = startupHost();
    // A look at the current state never replaces a change that is still waiting for its answer.
    if (!host || (action === "status" && latest.current?.timer !== undefined)) return;
    window.clearTimeout(latest.current?.timer);
    const requestId = crypto.randomUUID();
    if (action === "status") {
      latest.current = { requestId };
    } else {
      setError(undefined);
      setPending(true);
      const timer = window.setTimeout(() => {
        latest.current = undefined;
        setPending(false);
        setError("The Windows app didn't answer. Try again.");
      }, REPLY_WAIT_MS);
      latest.current = { requestId, timer };
    }
    host.postMessage({ type: REQUEST, requestId, action });
  }, []);

  useEffect(() => {
    const host = startupHost();
    if (!host) return undefined;
    const onMessage = (event: MessageEvent) => {
      const reply = readReply(event.data);
      if (!reply || reply.requestId !== latest.current?.requestId) return;
      window.clearTimeout(latest.current.timer);
      latest.current = undefined;
      setPending(false);
      if (reply.state) setState(reply.state);
      setError(reply.error);
    };
    // Startup apps in Windows can change it while this page is open.
    const look = () => send("status");
    host.addEventListener("message", onMessage);
    window.addEventListener("focus", look);
    look();
    return () => {
      host.removeEventListener("message", onMessage);
      window.removeEventListener("focus", look);
      window.clearTimeout(latest.current?.timer);
      latest.current = undefined;
    };
  }, [send]);

  return { state, error, pending, send };
}
