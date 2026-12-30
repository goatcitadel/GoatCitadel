import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { ProjectNavigation } from "./ProjectNavigation";
import type { ChatProjectFilterOption } from "./ChatConversationFilters";
import { ConversationListPanel, type ConversationListMessaging } from "./ConversationListPanel";

/** Project access and history in the expanded sidebar. */
export function ThreadList({
  rail,
  projectOptions,
  onOpenProjects,
  onRetryHistory,
  messaging,
  shownSessionId,
}: {
  rail: MissionThreadedSessionRailData;
  projectOptions?: readonly ChatProjectFilterOption[];
  onOpenProjects?: () => void;
  onRetryHistory?: () => void;
  messaging?: ConversationListMessaging;
  shownSessionId?: string | null;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col border-t border-line-subtle py-1">
      {onOpenProjects ? (
        <ProjectNavigation rail={rail} projectOptions={projectOptions} onOpenProjects={onOpenProjects} />
      ) : null}
      <ConversationListPanel
        rail={rail}
        projectOptions={projectOptions}
        messaging={messaging}
        shownSessionId={shownSessionId}
        onRetryHistory={onRetryHistory}
      />
    </div>
  );
}
