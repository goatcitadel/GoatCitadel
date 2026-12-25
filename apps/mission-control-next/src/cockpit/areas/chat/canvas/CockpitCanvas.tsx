import { useLayoutEffect } from "react";
import { CanvasPinnedPanel, CanvasTurnWidgets } from "./CanvasSession";
import { useSessionCanvas, type SessionCanvas } from "./use-session-canvas";

type OfferDraft = (text: string) => boolean | void;

/**
 * Reads the conversation's widgets, hands them to the transcript, and shows the pinned ones above the messages.
 * An open panel scrolls in its own space and never hides the conversation.
 */
export function CockpitCanvasPins({
  sessionId,
  workspaceId,
  onCanvas,
  onDraft,
  onFocusLost,
}: {
  sessionId: string;
  workspaceId: string | undefined;
  onCanvas: (canvas: SessionCanvas | undefined) => void;
  onDraft: OfferDraft;
  onFocusLost: () => void;
}) {
  const canvas = useSessionCanvas(sessionId, workspaceId, true);
  useLayoutEffect(() => {
    onCanvas(canvas);
    return () => onCanvas(undefined);
  }, [canvas, onCanvas]);
  const shown = canvas.widgets.some((widget) => widget.pinned);
  return (
    <div
      className={shown ? "mx-auto max-h-1/2 w-full max-w-3xl shrink-0 overflow-y-auto px-3 py-2 sm:px-6" : undefined}
    >
      <CanvasPinnedPanel canvas={canvas} onDraft={onDraft} onFocusLost={onFocusLost} />
    </div>
  );
}

/** The widgets one turn made, below it. */
export function CockpitTurnWidgets(props: { turnId: string; canvas: SessionCanvas; onDraft: OfferDraft }) {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3 px-3 pb-4 sm:px-6">
      <CanvasTurnWidgets {...props} />
    </div>
  );
}
