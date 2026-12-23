import { lazy, Suspense, type ComponentProps } from "react";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import type { ComposerProps } from "./ChatTextComposer.types";
import type { StartupDraftContext } from "./startup-draft-bridge";

const StartupDraftBridge = lazy(async () => ({ default: (await import("./startup-draft-bridge")).StartupDraftBridge }));

export function startupDraftFor(
  active: MissionThreadedActiveSessionSurfaceProps | null | undefined,
  workspaceId: string | undefined,
  selectedSessionId: string | undefined,
  recordId: string | undefined,
): StartupDraftContext | undefined {
  if (
    !active?.draftHydrated ||
    !selectedSessionId ||
    active.selectedSessionId !== selectedSessionId ||
    recordId !== selectedSessionId
  )
    return undefined;
  return {
    key: JSON.stringify([workspaceId, selectedSessionId]),
    label: active.sessionTitle || "this conversation",
    newChat: active.thread?.sessionId === selectedSessionId && active.thread.turns.length === 0,
  };
}

export function NativeStartupDraftGate(props: ComponentProps<typeof StartupDraftBridge>) {
  const host = typeof window !== "undefined" && (window as Window & { chrome?: { webview?: unknown } }).chrome?.webview;
  if (!host || !props.destination) return null;
  return (
    <Suspense fallback={null}>
      <StartupDraftBridge {...props} />
    </Suspense>
  );
}

const ChatTalkShortcut = lazy(async () => ({ default: (await import("./ChatTalkShortcut")).ChatTalkShortcut }));

/** Only the desktop app has a Talk shortcut key, so a browser never loads this. */
export function NativeTalkShortcutGate({
  active,
  blocked,
}: {
  active: MissionThreadedActiveSessionSurfaceProps | null | undefined;
  /** True where Chat shows no Talk button. */
  blocked?: boolean;
}) {
  const host =
    typeof window !== "undefined" && window.top === window
      ? (window as Window & { chrome?: { webview?: ComponentProps<typeof ChatTalkShortcut>["host"] } }).chrome?.webview
      : undefined;
  if (!host || !active) return null;
  const allowed = !blocked && !active.historicalReadOnly && !active.sending && !active.sessionControlBanner;
  return (
    <Suspense fallback={null}>
      <ChatTalkShortcut {...active} host={host} allowed={allowed} sessionId={active.selectedSessionId ?? undefined} />
    </Suspense>
  );
}

const ChromeShareDraft = lazy(async () => ({ default: (await import("./ChromeShareDraft")).ChromeShareDraft }));

function getChromeShareHost() {
  if (typeof window === "undefined" || window.top !== window || !window.crypto.randomUUID) return;
  return (window as Window & { chrome?: { webview?: ComponentProps<typeof ChromeShareDraft>["host"] } }).chrome
    ?.webview;
}

export function NativeChromeShareDraftGate({
  destination,
  allowed,
  composer,
}: {
  destination?: StartupDraftContext;
  allowed: boolean;
  composer: Pick<ComposerProps, "composerRef" | "onUploadFiles">;
}) {
  const host = getChromeShareHost();
  if (!host || !destination) return null;
  return (
    <Suspense fallback={null}>
      <ChromeShareDraft
        key={destination.key}
        host={host}
        destination={destination}
        allowed={allowed}
        onUploadFiles={composer.onUploadFiles}
        onReturnToDraft={() => composer.composerRef.current?.focus()}
      />
    </Suspense>
  );
}
