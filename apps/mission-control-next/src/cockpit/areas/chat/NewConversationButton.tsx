import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { startConversation } from "./conversation-reuse";

/** New, beside the list's own title: in the desktop rail's heading and in the phone sheet's title row. */
export function NewConversationButton({
  rail,
  unsentSessionId,
  onDone,
  touch = false,
}: {
  rail: MissionThreadedSessionRailData;
  /** The open conversation while it holds typed text or attachments: New never reuses it. */
  unsentSessionId?: string | null;
  onDone?: () => void;
  touch?: boolean;
}) {
  const { activeWorkspaceId } = useUiPreferences();
  return (
    <button
      type="button"
      onClick={() => {
        startConversation(rail, activeWorkspaceId ?? undefined, unsentSessionId);
        onDone?.();
      }}
      disabled={rail.creatingSession || rail.loading}
      className={`rounded-md border border-line-control px-2 py-1 text-xs font-medium text-accent hover:border-accent disabled:opacity-60 ${touch ? "min-h-11 px-3" : ""}`}
    >
      {rail.creatingSession ? "Creating…" : "New"}
    </button>
  );
}
