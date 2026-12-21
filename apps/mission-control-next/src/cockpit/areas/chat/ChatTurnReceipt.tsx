import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { presentChatTurnStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { formatDuration, plural } from "@goatcitadel/mission-control-shared/content/format";
import { formatAnswerReviewLabel } from "@goatcitadel/mission-control-shared/components/chat/chat-display-helpers";
import { useModelLabel } from "../../data/use-model-label";
import { ChevronRight, CircleCheck } from "lucide-react";
import { recordedCostLabel } from "./recorded-cost";
import { recordedTurnTime } from "./chat-turn-timing";

const RECEIPT_CLASS =
  "mt-2 flex min-h-9 w-full items-center gap-2 border-b border-line-subtle py-1 text-left text-xs text-fg-secondary max-sm:min-h-11";

/** The whole turn's recorded time; without a recorded finish, the model-call time, named as such (#499). */
function timeLabel(turn: ChatThreadTurnRecord): string | null {
  const total = recordedTurnTime(turn.trace);
  if (total.kind === "recorded") return `${formatDuration(total.ms)} total`;
  const modelMs = turn.trace.completion?.latencyMs;
  return modelMs ? `${formatDuration(modelMs)} model time` : null;
}

/**
 * The compact model, tools, sources, latency and cost receipt under a completed answer. It opens the Message tab of
 * the Chat inspector for this turn, so there is one message-details view; without that handler it is plain text.
 */
export function TurnReceipt({
  turn,
  onInspectTurn,
}: {
  turn: ChatThreadTurnRecord;
  onInspectTurn?: (turnId: string) => void;
}) {
  const usage = turn.trace.completion?.usage;
  const providerId = turn.trace.routing?.effectiveProviderId;
  const modelId = turn.trace.routing?.effectiveModel ?? turn.trace.model;
  const modelLabel = useModelLabel(providerId, modelId, Boolean(modelId));
  const status = presentChatTurnStatus(turn.trace.status);
  const review = formatAnswerReviewLabel(turn.trace);
  const details = [
    modelId ? modelLabel : null,
    turn.toolRuns.length ? plural(turn.toolRuns.length, "tool call") : null,
    turn.citations.length ? plural(turn.citations.length, "source") : null,
    timeLabel(turn),
    usage?.costUsd !== undefined ? `Cost ${recordedCostLabel(usage.costUsd, usage.costSource)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const summary = (
    <span className="min-w-0 flex-1 wrap-anywhere">
      <span className="font-medium">{status.label}</span>
      {details ? <span className={onInspectTurn ? "max-sm:sr-only" : undefined}> · {details}</span> : null}
      {review ? <span> · {review}</span> : null}
    </span>
  );
  if (!onInspectTurn) return <p className={RECEIPT_CLASS}>{summary}</p>;
  return (
    <button
      type="button"
      onClick={() => onInspectTurn(turn.turnId)}
      className={`${RECEIPT_CLASS} group/receipt hover:text-fg`}
    >
      <span className="order-last inline-flex shrink-0 items-center gap-1 font-medium text-accent group-hover/receipt:underline">
        What ran <ChevronRight aria-hidden="true" className="size-4" />
      </span>
      {status.tone === "done" ? <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-status-done" /> : null}
      {summary}
    </button>
  );
}
