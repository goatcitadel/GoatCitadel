import { lazy } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatApprovalModeState, ChatSessionRecord } from "@goatcitadel/contracts";
import { chatApprovalModeQueryKey } from "@goatcitadel/mission-control-shared/api/chat-approval-mode-key";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { DeferredChatLeaf } from "./DeferredChatLeaves";

const LazyChatManagedFiles = lazy(async () => ({
  default: (await import("./ChatManagedFiles")).ChatManagedFiles,
}));

export function useChatApprovalModeIntent(workspaceId: string) {
  const queryClient = useQueryClient();
  return (session: ChatSessionRecord) => {
    if (!session.projectId || session.scope === "external") return undefined;
    const query = queryClient.getQueryState<ChatApprovalModeState>(
      chatApprovalModeQueryKey(workspaceId, session.sessionId, session.projectId),
    );
    const observed = query?.data;
    if (!observed?.autoAvailable || observed.projectId !== session.projectId || observed.workspaceId !== workspaceId) {
      return undefined;
    }
    return {
      mode: observed.mode,
      modeRevision: observed.modeRevision,
      uncertain: observed.mode === "auto" && query?.status === "error",
    };
  };
}

export function ChatManagedFilesSlot({
  active,
  selectedSessionId,
  session,
  workspaceId,
  latestTurnId,
}: {
  active: MissionThreadedActiveSessionSurfaceProps | null;
  selectedSessionId: string | undefined;
  session: ChatSessionRecord | undefined;
  workspaceId: string;
  latestTurnId: string | undefined;
}) {
  if (
    !active ||
    !selectedSessionId ||
    active.selectedSessionId !== selectedSessionId ||
    !session?.projectId ||
    session.scope === "external"
  )
    return null;
  return (
    <DeferredChatLeaf
      label="Managed project files"
      identity={JSON.stringify([workspaceId, selectedSessionId, session.projectId])}
      loadingVisible={false}
    >
      <LazyChatManagedFiles
        sessionId={selectedSessionId}
        workspaceId={workspaceId}
        projectId={session.projectId}
        projectName={session.projectName}
        turnId={latestTurnId}
        turnActive={active.sending || active.hasActiveStream}
        canMutate={!active.historicalReadOnly}
        sendError={active.streamError}
      />
    </DeferredChatLeaf>
  );
}
