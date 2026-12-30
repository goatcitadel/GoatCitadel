import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { useContext, useMemo } from "react";
import { createPortal } from "react-dom";
import { ConversationSidebar } from "../../app/conversation-sidebar";
import { deferSheet } from "../../ui/DeferredSheet";
import type { ConversationListMessaging } from "./ConversationListPanel";
import { NewConversationButton } from "./NewConversationButton";
import { ThreadList } from "./ThreadList";
import { useTrackSeenReplies } from "./unseen-replies";

const ChatConversationsSheet = deferSheet(() =>
  import("./ChatConversationsSheet").then((module) => module.ChatConversationsSheet),
);

/** The list has one active home, even if the sidebar expands while its sheet is open. */
export function ChatConversationRail({
  rail,
  projectOptions,
  onOpenProjects,
  onRetryHistory,
  messaging,
  unsentSessionId,
  sheetOpen,
  onSheetOpenChange,
  conversationShown = true,
}: {
  rail: MissionThreadedRenderSurfaceInput["sessionRail"];
  projectOptions?: Parameters<typeof ThreadList>[0]["projectOptions"];
  onOpenProjects: () => void;
  onRetryHistory?: () => void;
  messaging?: ConversationListMessaging;
  unsentSessionId?: string | null;
  sheetOpen: boolean;
  onSheetOpenChange: (open: boolean) => void;
  /** False while a channel page or the build editor covers the selected conversation. */
  conversationShown?: boolean;
}) {
  // Here rather than in the list, which is unmounted while the sidebar is collapsed or the sheet is closed.
  const sessions = useMemo(
    () => [...rail.missionSessions, ...(rail.externalSessions ?? [])],
    [rail.missionSessions, rail.externalSessions],
  );
  const shownSessionId = conversationShown ? rail.selectedSessionId : null;
  useTrackSeenReplies(sessions, shownSessionId);
  const sidebar = useContext(ConversationSidebar);
  if (sidebar && !sheetOpen) {
    return (
      <>
        {createPortal(<NewConversationButton rail={rail} unsentSessionId={unsentSessionId} />, sidebar.newChat)}
        {createPortal(
          <ThreadList
            rail={rail}
            projectOptions={projectOptions}
            onOpenProjects={onOpenProjects}
            onRetryHistory={onRetryHistory}
            messaging={messaging}
            shownSessionId={shownSessionId}
          />,
          sidebar.history,
        )}
      </>
    );
  }
  return (
    <ChatConversationsSheet
      title="Conversations"
      navigation
      open={sheetOpen}
      onOpenChange={onSheetOpenChange}
      rail={rail}
      projectOptions={projectOptions}
      onOpenProjects={onOpenProjects}
      onRetryHistory={onRetryHistory}
      messaging={messaging}
      shownSessionId={shownSessionId}
      unsentSessionId={unsentSessionId}
    />
  );
}
