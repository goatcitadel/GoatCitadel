import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { Plus } from "lucide-react";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { startConversation } from "./conversation-reuse";

/** The sidebar's primary action and the navigation drawer share draft protection. */
export function NewConversationButton({
  rail,
  unsentSessionId,
  onDone,
}: {
  rail: MissionThreadedSessionRailData;
  /** The open conversation while it holds typed text or attachments: New never reuses it. */
  unsentSessionId?: string | null;
  onDone?: () => void;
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
      className="flex min-h-10 w-full items-center gap-2 rounded-md border border-line-control bg-accent/10 px-3 py-1 text-base font-medium text-fg transition-colors hover:border-accent hover:bg-accent/15 disabled:opacity-60 max-sm:min-h-11"
    >
      <Plus aria-hidden="true" className="size-4" />
      {rail.creatingSession ? "Creating…" : "New chat"}
    </button>
  );
}
