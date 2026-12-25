import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import {
  presentChatTurnStatus,
  type StatusPresentation,
} from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { liveTurnStatusLabel } from "./chat-vocabulary";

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
