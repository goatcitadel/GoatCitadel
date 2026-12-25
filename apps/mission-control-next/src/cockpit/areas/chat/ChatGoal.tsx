import { lazy, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ChatGoalRunResponse } from "@goatcitadel/contracts";
import { fetchChatGoalRun } from "@goatcitadel/mission-control-shared/api/chat-goal-runs";
import { subscribeRefresh } from "@goatcitadel/mission-control-shared/state/refresh-bus";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { DeferredChatLeaf } from "./DeferredChatLeaves";
import { CHAT_GOAL_SIGNAL, useChatGoalUi } from "./chat-goal-ui";

const LazyChatGoalCard = lazy(async () => ({ default: (await import("./ChatGoalCard")).ChatGoalCard }));
/** A check command can finish without any chat event, so a goal at work is read again on a timer. */
const RUNNING_REFRESH_MS = 3_000;

/** Reads the goal; the card's code loads only for a chat that has one, or when its form is opened. */
export function ChatGoal(props: {
  sessionId: string;
  workspaceId: string;
  latestTurnId: string | undefined;
  readOnly: boolean;
}) {
  const { sessionId, workspaceId } = props;
  const access = useProjectAccess(JSON.stringify([workspaceId, sessionId]));
  const queryKey = ["chat", "goal-run", access.identity];
  const query = useQuery<ChatGoalRunResponse>({
    queryKey,
    queryFn: () => fetchChatGoalRun(sessionId),
    retry: false,
    refetchInterval: ({ state }) => (state.data?.goalRun?.status === "running" ? RUNNING_REFRESH_MS : false),
  });
  const { refetch } = query;
  useEffect(
    () =>
      subscribeRefresh("chat", (signal) => {
        if (signal.source === CHAT_GOAL_SIGNAL) return;
        if (!signal.sessionId || signal.sessionId === sessionId) void refetch();
      }),
    [refetch, sessionId],
  );
  const requested = useChatGoalUi().formSessionId === sessionId;
  const status = query.data?.goalRun?.status;
  if (!requested && (!status || status === "ended")) return null;
  return (
    <DeferredChatLeaf label="Goal" identity={access.identity} loadingVisible={requested}>
      <LazyChatGoalCard {...props} {...{ access, queryKey, query, requested }} />
    </DeferredChatLeaf>
  );
}
