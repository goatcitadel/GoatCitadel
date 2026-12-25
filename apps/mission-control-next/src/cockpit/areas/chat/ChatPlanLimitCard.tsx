import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import {
  cancelPlanLimitRetry,
  fetchPlanLimitRetry,
  schedulePlanLimitRetry,
} from "@goatcitadel/mission-control-shared/api/chat";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { useProviderLabelLookup } from "../../data/use-model-label";
import { Button } from "../../ui/Button";
import { TimeText } from "../../ui/TimeText";
import { ChatRetryConfirmDialog, countEffectfulTools } from "./ChatRetryConfirmDialog";
import { ChatTurnNote } from "./ChatTurnNote";
import { describeResetTime, describeRetryTime, nextMidnight, planName } from "./plan-limit-words";

/** The current time, read again when the limit resets and at each midnight, so the card's words stay true. */
function useCardNow(resetsAt: string | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!resetsAt) return;
    const reset = Date.parse(resetsAt);
    const midnight = nextMidnight(now);
    const next = reset > now ? Math.min(reset, midnight) : midnight;
    const timer = setTimeout(() => setNow(Date.now()), next - now + 50);
    return () => clearTimeout(timer);
  }, [resetsAt, now]);
  return now;
}

/**
 * The card under an answer that a subscription's usage limit stopped: which plan, when it resets, and the two ways on.
 * The Gateway holds the retry, so it runs with this page closed. Only the latest answer offers the ways on.
 */
export function ChatPlanLimitCard({
  turn,
  actionable,
  onChooseModel,
}: {
  turn: ChatThreadTurnRecord;
  /** This is the latest answer and it can be sent again. */
  actionable: boolean;
  onChooseModel?: () => void;
}) {
  const { sessionId } = turn.trace;
  const resetsAt = turn.trace.failure?.planLimit?.resetsAt;
  const providerId = turn.trace.routing?.effectiveProviderId;
  const providerLabel = useProviderLabelLookup(Boolean(providerId))(providerId);
  const now = useCardNow(resetsAt);
  const ahead = resetsAt !== undefined && Date.parse(resetsAt) > now;
  const noteId = useId();
  const client = useQueryClient();
  const queryKey = ["chat", "plan-limit-retry", sessionId] as const;
  const waiting = useQuery({
    queryKey,
    queryFn: () => fetchPlanLimitRetry(sessionId),
    enabled: actionable && resetsAt !== undefined,
  });
  // Once a newer message follows, the Gateway drops the retry, so an older card must not keep promising it.
  const retry = actionable && waiting.data?.item?.turnId === turn.turnId ? waiting.data.item : undefined;
  // A failed lookup is not "no retry": one may be waiting, and this card is where it can be cancelled.
  const lookupFailed = actionable && waiting.data === undefined && waiting.errorUpdateCount > 0;
  // The pressed button is replaced by the next one, so focus follows to it and its description says what happened.
  const moveFocus = useRef(false);
  const swap = useMutation({
    mutationFn: (next: "set" | "cancel" | "check") => {
      if (next === "check") return fetchPlanLimitRetry(sessionId);
      return next === "set" ? schedulePlanLimitRetry(sessionId, turn.turnId) : cancelPlanLimitRetry(sessionId);
    },
    onSuccess: async (response) => {
      await client.cancelQueries({ queryKey });
      moveFocus.current = true;
      client.setQueryData(queryKey, response);
    },
    onError: () => client.invalidateQueries({ queryKey }),
  });
  const focusNext = (element: HTMLButtonElement | null) => {
    if (!element || !moveFocus.current) return;
    moveFocus.current = false;
    element.focus({ preventScroll: true });
  };
  // With no button left to take it (the limit has reset), the card's own text keeps the reader's place.
  const note = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    note.current?.focus({ preventScroll: true });
  });
  const [confirming, setConfirming] = useState(false);
  const effectfulTools = countEffectfulTools(turn);
  const setRetry = () => (effectfulTools ? setConfirming(true) : swap.mutate("set"));

  const name = planName(providerId, providerLabel);
  const isWaiting = retry?.status === "waiting";
  const resetTime = resetsAt ? <TimeText value={resetsAt} text={describeResetTime(resetsAt, now)} /> : null;
  let explanation: ReactNode = `${name}. It didn't say when it resets.`;
  if (isWaiting) explanation = "You can close this chat. GoatCitadel needs to be running.";
  else if (resetTime && retry?.status === "failed") {
    explanation = <>The retry set for {resetTime} couldn&apos;t start. Use Retry below.</>;
  } else if (resetTime) {
    explanation = (
      <>
        {name}. It {ahead ? "resets" : "was due to reset"} {resetTime}.
      </>
    );
  }
  const problem = swap.isError
    ? describeApiError(swap.error).summary
    : lookupFailed
      ? "Couldn't check whether a retry is already waiting."
      : null;
  return (
    <ChatTurnNote label="Plan limit" icon={Clock} tone="waiting">
      <p className="font-medium text-fg">
        {isWaiting ? (
          <>
            Trying again <TimeText value={retry.retryAt} text={describeRetryTime(retry.retryAt, now)} />
          </>
        ) : (
          "You've reached your plan's limit"
        )}
      </p>
      <p id={noteId} ref={note} tabIndex={-1}>
        {explanation}
      </p>
      {actionable ? (
        <div className="flex flex-wrap gap-2">
          {isWaiting ? (
            <Button
              key="cancel"
              ref={focusNext}
              size="sm"
              aria-describedby={noteId}
              loading={swap.isPending}
              loadingLabel="Cancelling…"
              onClick={() => swap.mutate("cancel")}
            >
              Cancel
            </Button>
          ) : (
            <>
              {lookupFailed ? (
                <Button
                  key="check"
                  size="sm"
                  aria-describedby={noteId}
                  loading={swap.isPending}
                  loadingLabel="Checking…"
                  onClick={() => swap.mutate("check")}
                >
                  Check again
                </Button>
              ) : null}
              {ahead && resetsAt && waiting.data ? (
                <Button
                  key="set"
                  ref={focusNext}
                  size="sm"
                  variant="primary"
                  aria-describedby={noteId}
                  loading={swap.isPending}
                  loadingLabel="Setting the retry…"
                  onClick={setRetry}
                >
                  {`Try again ${describeRetryTime(resetsAt, now)}`}
                </Button>
              ) : null}
              {onChooseModel ? (
                <Button size="sm" onClick={onChooseModel}>
                  Choose another model
                </Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {problem ? (
        <p role="alert" className="text-status-failed">
          {problem}
        </p>
      ) : null}
      <ChatRetryConfirmDialog
        effectfulTools={effectfulTools}
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={() => {
          setConfirming(false);
          swap.mutate("set");
        }}
      />
    </ChatTurnNote>
  );
}
