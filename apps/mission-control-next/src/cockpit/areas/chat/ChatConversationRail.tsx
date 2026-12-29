import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { useContext } from "react";
import { createPortal } from "react-dom";
import { ConversationSidebar } from "../../app/conversation-sidebar";
import { ChatConversationsSheet } from "./ChatConversationsSheet";
import type { ConversationListMessaging } from "./ConversationListPanel";
import { NewConversationButton } from "./NewConversationButton";
import { ThreadList } from "./ThreadList";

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
}: {
  rail: MissionThreadedRenderSurfaceInput["sessionRail"];
  projectOptions?: Parameters<typeof ThreadList>[0]["projectOptions"];
  onOpenProjects: () => void;
  onRetryHistory?: () => void;
  messaging?: ConversationListMessaging;
  unsentSessionId?: string | null;
  sheetOpen: boolean;
  onSheetOpenChange: (open: boolean) => void;
}) {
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
          />,
          sidebar.history,
        )}
      </>
    );
  }
  return (
    <ChatConversationsSheet
      open={sheetOpen}
      onOpenChange={onSheetOpenChange}
      rail={rail}
      projectOptions={projectOptions}
      onOpenProjects={onOpenProjects}
      onRetryHistory={onRetryHistory}
      messaging={messaging}
      unsentSessionId={unsentSessionId}
    />
  );
}
