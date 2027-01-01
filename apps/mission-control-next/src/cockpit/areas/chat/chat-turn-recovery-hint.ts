import {
  DAILY_SPENDING_RESET_NOTE,
  getChatTurnRecoveryActionSummary,
  type ChatThreadTurnRecord,
} from "@goatcitadel/contracts";
import { canRetryTurn } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import { formatClockTime } from "@goatcitadel/mission-control-shared/content/format";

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

/** A goal's own limit ends a reply with the same class as the daily limit, but the card's daily-limit words don't fit it. */
const stoppedByGoalLimit = ({ trace: { failure } }: ChatThreadTurnRecord): boolean =>
  failure?.failureClass === "budget_exceeded" && failure.recommendedAction === "continue_from_partial";

export const shownFailureClass = (turn: ChatThreadTurnRecord) =>
  stoppedByGoalLimit(turn) ? undefined : turn.trace.failure?.failureClass;

/** Channel messages must never suggest a recovery that resends a message through a channel. */
export function recoveryHint(turn: ChatThreadTurnRecord, resendable: boolean): string {
  if (!resendable) return RUN_DETAILS_HINT;
  if (stoppedByGoalLimit(turn)) return "This goal used up the limit you set. Keep going on the goal allows more.";
  const failure = turn.trace.failure;
  if (failure?.replyStop === "user_limit") return "Ask GoatCitadel to continue, or change the limit.";
  if (failure?.replyStop === "agent_limit")
    return "Ask GoatCitadel to continue. A new run starts with the agent's full limits.";
  if (failure?.failureClass === "budget_exceeded") {
    const stoppedAt = turn.trace.finishedAt ?? turn.trace.startedAt;
    return spendingLimitHint(failure.message, stoppedAt, turn.trace.status === "failed");
  }
  const recommended = failure?.recommendedAction;
  if (recommended) return getChatTurnRecoveryActionSummary(recommended);
  return canRetryTurn(turn) ? "Use Retry, or Run details under More, below this message." : RUN_DETAILS_HINT;
}
