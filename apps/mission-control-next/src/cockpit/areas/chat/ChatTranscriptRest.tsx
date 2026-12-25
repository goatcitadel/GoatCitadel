import { ChatInspectorLoadFailure } from "./ChatInspectorLoadFailure";

/** Stands in for the older turns of a long conversation while the list that shows them loads, or could not load. */
export function ChatTranscriptRest({
  failed,
  turnCount,
  onRetry,
  isCurrent,
}: {
  failed: boolean;
  turnCount: number;
  onRetry: () => void;
  isCurrent: () => boolean;
}) {
  if (!failed) {
    return (
      <p role="status" className="p-3 text-sm text-fg-muted">
        Loading {turnCount} conversation turns…
      </p>
    );
  }
  return (
    <p role="alert" className="p-3 text-sm text-fg-muted">
      More messages could not be shown. Visible messages and pending decisions are still available.{" "}
      <button type="button" onClick={onRetry} className="text-accent underline">
        Try again
      </button>{" "}
      · <ChatInspectorLoadFailure current={isCurrent} />
    </p>
  );
}
