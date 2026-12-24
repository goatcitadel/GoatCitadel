import { useEffect, useRef } from "react";
import type { ChatThreadResponse } from "@goatcitadel/contracts";
import { isChatErrorAlreadyShownByTurn } from "../chat-error-copy";

/** The answer at the end of the version of the conversation the operator sees. */
export function latestSelectedTurn(thread: ChatThreadResponse | null | undefined) {
  return thread?.turns.filter((turn) => turn.branch?.isSelectedPath).at(-1) ?? thread?.turns.at(-1);
}

/**
 * Clears an error once a newer answer replaces the failed one that explained it. A retry the Gateway starts by itself
 * never passes through Send or Retry, which clear the error in this page.
 */
export function useSupersededTurnError({
  error,
  thread,
  setUiError,
}: {
  error: string | null;
  thread: ChatThreadResponse | null | undefined;
  setUiError: (value: null) => void;
}): void {
  const explained = useRef<{ error: string; turnId: string } | null>(null);
  const turn = latestSelectedTurn(thread);
  const turnId = turn?.turnId;
  const shown = isChatErrorAlreadyShownByTurn({
    error,
    turnStatus: turn?.trace?.status,
    assistantContent: turn?.assistantMessage?.content,
  });
  useEffect(() => {
    if (!error) {
      explained.current = null;
      return;
    }
    if (!turnId) return;
    if (shown) {
      explained.current = { error, turnId };
      return;
    }
    if (explained.current?.error !== error || explained.current.turnId === turnId) return;
    explained.current = null;
    setUiError(null);
  }, [error, shown, turnId, setUiError]);
}
