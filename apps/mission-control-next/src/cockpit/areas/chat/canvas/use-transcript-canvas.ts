import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { useSessionCanvas } from "./use-session-canvas";

/** The open conversation's Canvas widgets, and the way a widget offers words to the composer. */
export function useTranscriptCanvas(props: MissionThreadedActiveSessionSurfaceProps) {
  const canvas = useSessionCanvas(
    props.thread?.sessionId ?? null,
    props.workspaceId,
    Boolean(
      props.thread?.hasCanvasWidgets ||
      props.thread?.turns.some((turn) => turn.generatedArtifacts?.some((artifact) => artifact.kind === "canvas")),
    ),
  );
  // A widget may suggest words for the composer, but never replaces the operator's own and never sends.
  const addCanvasDraft = (text: string) => {
    if (props.draft.trim() || props.historicalReadOnly || props.sending) return false;
    props.onDraftChange(text);
    props.composerRef.current?.focus();
    return true;
  };
  return { canvas, addCanvasDraft };
}
