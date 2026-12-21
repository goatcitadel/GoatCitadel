import { getChatTurnRecoveryActionSummary, type ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { canRetryTurn } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import {
  presentChatTurnStatus,
  type StatusPresentation,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { liveTurnStatusLabel } from "./chat-vocabulary";

const RUN_DETAILS_HINT = "Use Run details under More, below this message.";

/** Channel messages must never suggest a recovery that resends a message through a channel. */
export function recoveryHint(turn: ChatThreadTurnRecord, resendable: boolean): string {
  if (!resendable) return RUN_DETAILS_HINT;
  const recommended = turn.trace.failure?.recommendedAction;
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
