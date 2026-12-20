import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { ChatGoalRequest, ChatSessionRecord } from "@goatcitadel/contracts";
import { fetchChatSessionGoal, steerChatSession } from "@goatcitadel/mission-control-shared/api/client";
import { getGatewayCallerScopeRevision } from "@goatcitadel/mission-control-shared/api/access-scope";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import type { ChatThreadNotice } from "@goatcitadel/mission-control-shared/components/chat/ChatThreadPrimitives";
import type { useChatSessionData } from "./useChatSessionData";

export type ChatGoalActionsInput = {
  workspaceId: string;
  selectedSessionId: string | null;
  selectedSessionRevisionRef: { readonly current: number };
  selectedSessionIntentRef: { readonly current: string | null };
  expectedTurnId?: string;
  selectedSession: ChatSessionRecord | null;
  historyView: "active" | "archived";
  loadSidebar: ReturnType<typeof useChatSessionData>["loadSidebar"];
  setPinnedGoal: Dispatch<SetStateAction<string | undefined>>;
  refreshChatSessionAggregate: (
    sessionId: string,
    options: { preserveSelection: true; current: () => boolean },
  ) => Promise<void>;
  setUiError: (value: string | null) => void;
  pushLocalNotice: (content: string, tone?: ChatThreadNotice["tone"], current?: () => boolean) => void;
};

export function useChatGoalActions({
  workspaceId,
  selectedSessionId,
  selectedSessionRevisionRef,
  selectedSessionIntentRef,
  expectedTurnId,
  selectedSession,
  historyView,
  loadSidebar,
  setPinnedGoal,
  refreshChatSessionAggregate,
  setUiError,
  pushLocalNotice,
}: ChatGoalActionsInput) {
  const { current: accessCurrent } = useProjectAccess(JSON.stringify([workspaceId, selectedSessionId]));
  const captureCurrent = useCallback(() => {
    const selectionRevision = selectedSessionRevisionRef.current;
    const callerRevision = getGatewayCallerScopeRevision();
    return () =>
      accessCurrent() &&
      callerRevision === getGatewayCallerScopeRevision() &&
      selectionRevision === selectedSessionRevisionRef.current &&
      selectedSessionId === selectedSessionIntentRef.current;
  }, [accessCurrent, selectedSessionId, selectedSessionIntentRef, selectedSessionRevisionRef]);

  const updateGoal = useCallback(
    async (change: ChatGoalRequest | null) => {
      const current = captureCurrent();
      if (!selectedSessionId || !selectedSession || !current()) return;
      try {
        const { applyChatGoalChange } = await import("./chat-goal-change.js");
        await applyChatGoalChange(selectedSessionId, selectedSession.revision, change, {
          current,
          historyView,
          loadSidebar,
          setPinnedGoal,
          refreshChatSessionAggregate,
          setUiError,
          pushLocalNotice,
        });
      } catch (cause) {
        if (!current()) return;
        const fallback = change ? "Failed to set goal." : "Failed to clear goal.";
        setUiError(cause instanceof Error ? cause.message : fallback);
      }
    },
    [
      captureCurrent,
      historyView,
      loadSidebar,
      pushLocalNotice,
      refreshChatSessionAggregate,
      selectedSession,
      selectedSessionId,
      setPinnedGoal,
      setUiError,
    ],
  );

  const handleSetGoal = useCallback(
    (goal: string, turnBudget?: number) => updateGoal({ goal, turnBudget }),
    [updateGoal],
  );
  const handleClearGoal = useCallback(() => updateGoal(null), [updateGoal]);

  const handleGoalStatus = useCallback(async () => {
    const current = captureCurrent();
    if (!selectedSessionId || !current()) {
      return;
    }
    try {
      const response = await fetchChatSessionGoal(selectedSessionId);
      if (!current()) return;
      setPinnedGoal((previous) => (current() ? (response.goal ?? undefined) : previous));
      if (response.goal) {
        const budgetSuffix =
          response.turnBudget !== null && response.turnBudget !== undefined
            ? ` (${response.turnsUsed}/${response.turnBudget} turns)`
            : "";
        pushLocalNotice(`Goal: ${response.goal}${budgetSuffix}`, "neutral", current);
      } else {
        pushLocalNotice("No pinned goal.", "neutral", current);
      }
    } catch (cause) {
      if (current()) setUiError(cause instanceof Error ? cause.message : "Failed to fetch goal status.");
    }
  }, [captureCurrent, pushLocalNotice, selectedSessionId, setPinnedGoal, setUiError]);

  /** Stale notices are discarded independently of the Gateway acceptance result. */
  const handleSteerMidTurn = useCallback(
    async (instruction: string): Promise<boolean> => {
      const current = captureCurrent();
      if (!current()) return false;
      if (!selectedSessionId || !expectedTurnId) {
        pushLocalNotice(
          "No active reply is ready for instructions. Check the conversation and try again.",
          "warning",
          current,
        );
        return false;
      }
      try {
        const response = await steerChatSession(selectedSessionId, { instruction, expectedTurnId });
        const accepted =
          response.accepted && response.turnId === expectedTurnId && response.sessionId === selectedSessionId;
        if (current()) {
          if (accepted) pushLocalNotice("Steering instruction queued.", "success", current);
          else pushLocalNotice(response.reason ?? "Steering instruction not accepted.", "warning", current);
        }
        return accepted;
      } catch (cause) {
        if (current()) setUiError(cause instanceof Error ? cause.message : "Failed to send steering instruction.");
        return false;
      }
    },
    [captureCurrent, expectedTurnId, pushLocalNotice, selectedSessionId, setUiError],
  );

  return { handleSetGoal, handleClearGoal, handleGoalStatus, handleSteerMidTurn };
}
