import { isChatTurnTerminalStatus, type ChatThreadTurnRecord } from "@goatcitadel/contracts";

/**
 * A finished turn is retryable when it produced assistant output, was cancelled,
 * or failed with a retryable failure. Cancelled and interrupted turns can have
 * no assistant message at all.
 */
export function canRetryTurn(turn: Pick<ChatThreadTurnRecord, "assistantMessage" | "trace">): boolean {
  return (
    isChatTurnTerminalStatus(turn.trace.status) &&
    (Boolean(turn.assistantMessage) || turn.trace.status === "cancelled" || turn.trace.failure?.retryable === true)
  );
}
