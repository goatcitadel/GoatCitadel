import {
  DAILY_SPENDING_RESET_NOTE,
  getChatTurnRecoveryActionSummary,
  type ChatThreadTurnRecord,
} from "@goatcitadel/contracts";
import { canRetryTurn } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import { formatClockTime } from "@goatcitadel/mission-control-shared/content/format";
import {
  presentChatTurnStatus,
  type StatusPresentation,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { liveTurnStatusLabel } from "./chat-vocabulary";

const RUN_DETAILS_HINT = "Use Run details under More, below this message.";

/**
 * The spending day is a UTC day, so it starts again at a different local time for everyone. A stopped answer with no
 * work to keep already gives the ways forward as its own text, so the card adds only that time. Waiting does not
 * help when the limit is $0 or today's cost can't be read; the stop reason then has no reset note.
 */
export function spendingLimitHint(reason: string, stoppedAt: string, waysGiven: boolean, now = Date.now()): string {
  if (!reason.includes(DAILY_SPENDING_RESET_NOTE)) return waysGiven ? "Change the limit, then use Retry." : reason;
  const resetsAt = new Date(stoppedAt).setUTCHours(24, 0, 0, 0);
  if (resetsAt <= now) return "A new day has started, so you can continue now.";
  const time = formatClockTime(resetsAt);
  return waysGiven
    ? `The day starts again at ${time} your time.`
    : `Raise or remove the limit, switch to a subscription or local model, or continue after ${time}.`;
}

/** Channel messages must never suggest a recovery that resends a message through a channel. */
export function recoveryHint(turn: ChatThreadTurnRecord, resendable: boolean): string {
  if (!resendable) return RUN_DETAILS_HINT;
  const failure = turn.trace.failure;
  if (failure?.failureClass === "budget_exceeded") {
    const stoppedAt = turn.trace.finishedAt ?? turn.trace.startedAt;
    return spendingLimitHint(failure.message, stoppedAt, turn.trace.status === "failed");
  }
  const recommended = failure?.recommendedAction;
  if (recommended) return getChatTurnRecoveryActionSummary(recommended);
  return canRetryTurn(turn) ? "Use Retry, or Run details under More, below this message." : RUN_DETAILS_HINT;
}

/** A stream may remain connected while execution is waiting for a decision or a tool. */
export function turnProgress(turn: ChatThreadTurnRecord, streaming: boolean, answered: boolean): StatusPresentation {
  if (!streaming || turn.trace.status !== "running") return presentChatTurnStatus(turn.trace.status);
  const thinking = !answered && turn.thinking?.trim() && turn.trace.reflection?.answerReview?.outcome !== "running";
  return { tone: "running", label: thinking ? "Thinking" : liveTurnStatusLabel(turn.trace) };
}

/** The Message inspector already links to a routine completed run. Keep supervised work and unresolved states inline. */
export function runRecordedInReceipt(
  props: MissionThreadedActiveSessionSurfaceProps,
  turn?: ChatThreadTurnRecord | null,
) {
  return Boolean(
    turn?.assistantMessage?.content &&
    turn.trace.status === "completed" &&
    turn.trace.durable?.status === "completed" &&
    !props.hasActiveStream &&
    !props.delegationRun &&
    !props.pendingApproval &&
    !props.streamError,
  );
}
