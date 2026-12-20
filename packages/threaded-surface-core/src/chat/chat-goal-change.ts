import type { ChatGoalRequest } from "@goatcitadel/contracts";
import {
  ApiRequestError,
  clearChatSessionGoal,
  setChatSessionGoal,
} from "@goatcitadel/mission-control-shared/api/client";
import { withFreshReads } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import type { ChatGoalActionsInput } from "./useChatGoalActions";

type GoalChangeOwner = Pick<
  ChatGoalActionsInput,
  "historyView" | "loadSidebar" | "setPinnedGoal" | "refreshChatSessionAggregate" | "setUiError" | "pushLocalNotice"
> & { current: () => boolean };

/** Load the write and recovery paths only when the operator sets or clears a goal. */
export async function applyChatGoalChange(
  sessionId: string,
  expectedRevision: number,
  change: ChatGoalRequest | null,
  owner: GoalChangeOwner,
) {
  const { current, historyView, loadSidebar, setPinnedGoal, refreshChatSessionAggregate, setUiError, pushLocalNotice } = owner;
  // The active chat or caller can change while this module loads.
  if (!current()) return;
  let response;
  try {
    response = change
      ? await setChatSessionGoal(sessionId, { ...change, expectedRevision })
      : await clearChatSessionGoal(sessionId, expectedRevision);
  } catch (cause) {
    if (!current()) return;
    if (!(cause instanceof ApiRequestError) || cause.status !== 409) throw cause;
    let guidance = change
      ? "This chat changed elsewhere. Your goal draft is preserved; review it and retry."
      : "This chat changed elsewhere. Review the latest goal, then clear it again.";
    try {
      // A new selection must not join this conflict's in-flight GET, even for the same session.
      await withFreshReads(() => refreshChatSessionAggregate(sessionId, { preserveSelection: true, current }));
    } catch {
      guidance = "This chat changed elsewhere. Reload the chat to see the latest goal before trying again.";
    }
    if (current()) setUiError(guidance);
    return;
  }

  if (!current()) return;
  const pinned = change ? response.goal ?? undefined : undefined;
  setPinnedGoal((previous) => (current() ? pinned : previous));
  await loadSidebar(historyView, { bypassCache: true, preserveSelection: true });
  if (current()) {
    pushLocalNotice(change ? `Goal set: ${pinned ?? change.goal}` : "Goal cleared.", "success", current);
  }
}
