import { useEffect, useId, useRef, useState } from "react";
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
import { ChatRetryConfirmDialog, countEffectfulTools } from "./ChatRetryConfirmDialog";
import { ChatTurnNote } from "./ChatTurnNote";
import { describeResetTime, describeRetryTime, planName } from "./plan-limit-words";

/** The longest delay a browser timer keeps; a later reset is checked again when this one ends. */
const MAX_TIMER_MS = 2_147_000_000;

/** The current time, read again at the moment the limit resets so the card's words change with it. */
function useNowUntil(resetsAt: string | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const left = resetsAt ? Date.parse(resetsAt) - now : 0;
    if (!(left > 0)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(left + 50, MAX_TIMER_MS));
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
  const now = useNowUntil(resetsAt);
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
  // The pressed button is replaced by its opposite, so focus follows to it and its description says what happened.
  const moveFocus = useRef(false);
  const swap = useMutation({
    mutationFn: (next: "set" | "cancel") =>
      next === "set" ? schedulePlanLimitRetry(sessionId, turn.turnId) : cancelPlanLimitRetry(sessionId),
    onSuccess: async (response) => {
      moveFocus.current = true;
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, response);
    },
    onError: () => client.invalidateQueries({ queryKey }),
  });
  const focusNext = (element: HTMLButtonElement | null) => {
    if (!element || !moveFocus.current) return;
    moveFocus.current = false;
    element.focus({ preventScroll: true });
  };
  const [confirming, setConfirming] = useState(false);
  const effectfulTools = countEffectfulTools(turn);
  const setRetry = () => (effectfulTools ? setConfirming(true) : swap.mutate("set"));

  const name = planName(providerId, providerLabel);
  const isWaiting = retry?.status === "waiting";
  const limitText = !resetsAt
    ? `${name}. It didn't say when it resets.`
    : ahead
      ? `${name}. It resets ${describeResetTime(resetsAt, now)}.`
      : `${name}. It was due to reset ${describeResetTime(resetsAt, now)}.`;
  const missed =
    retry?.status === "failed" && resetsAt
      ? `The retry set for ${describeResetTime(resetsAt, now)} couldn't start. Use Retry below.`
      : null;
  return (
    <ChatTurnNote label="Plan limit" icon={Clock} tone="waiting">
      <p className="font-medium text-fg">
        {isWaiting ? `Trying again ${describeRetryTime(retry.retryAt, now)}` : "You've reached your plan's limit"}
      </p>
      <p id={noteId}>
        {isWaiting ? "You can close this chat. GoatCitadel needs to be running." : (missed ?? limitText)}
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
              {ahead && resetsAt && !waiting.isPending ? (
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
      {swap.isError ? (
        <p role="alert" className="text-status-failed">
          {describeApiError(swap.error).summary}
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
