import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";
import { Sheet } from "../../ui/Sheet";
import type { ChatProjectFilterOption } from "./ChatConversationFilters";
import { NewConversationButton } from "./NewConversationButton";
import { ConversationListPanel, type ConversationListMessaging } from "./ConversationListPanel";

/**
 * Below the desktop rail, the header's Conversations button opens this sheet: the same list, filters and history
 * actions as the rail, as buttons rather than options of a native select. Choosing or starting a conversation closes it.
 */
export function ChatConversationsSheet({
  open,
  onOpenChange,
  rail,
  projectOptions,
  onOpenProjects,
  messaging,
  unsentSessionId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rail: MissionThreadedRenderSurfaceInput["sessionRail"];
  projectOptions?: readonly ChatProjectFilterOption[];
  onOpenProjects?: () => void;
  messaging?: ConversationListMessaging;
  unsentSessionId?: string | null;
}) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Conversations"
      headerAction={
        <NewConversationButton rail={rail} unsentSessionId={unsentSessionId} onDone={() => onOpenChange(false)} touch />
      }
    >
      <ConversationListPanel
        rail={rail}
        projectOptions={projectOptions}
        inSheet
        onDone={() => onOpenChange(false)}
        onOpenProjects={onOpenProjects}
        messaging={messaging}
        unsentSessionId={unsentSessionId}
      />
    </Sheet>
  );
}
