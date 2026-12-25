import { lazy, useState } from "react";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { DeferredChatLeaf } from "../DeferredChatLeaves";
import type { SessionCanvas } from "./use-session-canvas";

const CockpitCanvasPins = lazy(async () => ({ default: (await import("./CockpitCanvas")).CockpitCanvasPins }));
const CockpitTurnWidgets = lazy(async () => ({ default: (await import("./CockpitCanvas")).CockpitTurnWidgets }));

/** The open conversation's Canvas widgets. A conversation without any loads no Canvas code. */
export function useTranscriptCanvas(props: MissionThreadedActiveSessionSurfaceProps) {
  const [canvas, setCanvas] = useState<SessionCanvas>();
  const { thread, workspaceId, composerRef } = props;
  const focusComposer = () => composerRef.current?.focus();
  // A widget may suggest words for the composer, but never replaces the operator's own and never sends.
  const offerDraft = (text: string) => {
    if (props.draft.trim() || props.historicalReadOnly || props.sending) return false;
    props.onDraftChange(text);
    focusComposer();
    return true;
  };
  const hasWidgets =
    thread?.hasCanvasWidgets ||
    thread?.turns.some((turn) => turn.generatedArtifacts?.some((artifact) => artifact.kind === "canvas"));
  const identity = JSON.stringify([workspaceId, thread?.sessionId]);
  return {
    pinnedWidgets:
      thread && hasWidgets ? (
        <DeferredChatLeaf label="Pinned widgets" identity={identity} loadingVisible={false}>
          <CockpitCanvasPins
            key={identity}
            sessionId={thread.sessionId}
            workspaceId={workspaceId}
            onCanvas={setCanvas}
            onDraft={offerDraft}
            onFocusLost={focusComposer}
          />
        </DeferredChatLeaf>
      ) : null,
    turnWidgets: (turnId: string) =>
      canvas?.widgets.some((widget) => widget.turnId === turnId) ? (
        <DeferredChatLeaf label="Canvas widgets" identity={turnId}>
          <CockpitTurnWidgets canvas={canvas} turnId={turnId} onDraft={offerDraft} />
        </DeferredChatLeaf>
      ) : null,
  };
}
