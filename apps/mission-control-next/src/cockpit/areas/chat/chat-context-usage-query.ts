import type { ChatContextUsageResponse } from "@goatcitadel/contracts";
import { fetchChatContextUsage } from "@goatcitadel/mission-control-shared/api/chat";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { useQuery } from "@tanstack/react-query";

export interface ChatContextUsageProps {
  active: MissionThreadedActiveSessionSurfaceProps | null;
  sessionId: string | undefined;
}

/** The size changes when an answer finishes or another version of it is chosen, so the last turn is part of the key. */
export function useChatContextUsageQuery({ active, sessionId }: ChatContextUsageProps) {
  const known = active?.selectedSessionId === sessionId ? sessionId : undefined;
  const lastTurn = active?.thread?.turns.filter((turn) => turn.branch.isSelectedPath).at(-1);
  const queryKey = ["chat", "context-usage", known, lastTurn?.turnId, lastTurn?.trace.status] as const;
  const usage = useQuery({
    queryKey,
    queryFn: () => fetchChatContextUsage(known!),
    enabled: Boolean(known && lastTurn),
    placeholderData: (previous: ChatContextUsageResponse | undefined) =>
      previous?.sessionId === known ? previous : undefined,
  });
  return { usage, queryKey };
}
