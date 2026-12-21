import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe } from "lucide-react";
import {
  fetchBrowserErrandStatus,
  finishBrowserErrand,
  continueBrowserResearch,
  canContinueBrowserResearch,
  stopBrowserErrand,
  type BrowserErrandOutcome,
  type BrowserErrandStatus,
} from "@goatcitadel/mission-control-shared/api/browser-errands";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { presentBrowserErrand } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { AttachmentImage } from "../../ui/AttachmentImage";
import { Button } from "../../ui/Button";
import { StatusBadge } from "../../ui/StatusBadge";

// Loaded only when the operator opens it, so a bot-check pause costs Chat's first load nothing.
const ChatBrowserErrandRemotePanel = lazy(async () => ({
  default: (await import("./ChatBrowserErrandRemotePanel")).ChatBrowserErrandRemotePanel,
}));

const POLL_MS = 2_000;
const MAX_POLL_MS = 30_000;
/** Until Chat shows a waiting step approval, it re-reads its approvals this often, in case an earlier read failed. */
const WAITING_REANNOUNCE_MS = 10_000;

/**
 * How long until the next status read, or false to stop. Failing reads back off (4 s, 8 s, ... up to 30 s) while the
 * tool run is open and stop once it has closed, so a dead Gateway or a lost sign-in is not asked every 2 s forever.
 * `consecutiveFailures` counts failed polls since the last good one; TanStack's own `fetchFailureCount` restarts at
 * every fetch, so it cannot carry a backoff across polls.
 */
export function errandPollInterval(state: {
  data: BrowserErrandStatus | null | undefined;
  status: string;
  consecutiveFailures: number;
  toolRunOpen: boolean;
}): number | false {
  if (state.data?.state === "finished") return false;
  if (state.data === null && !state.toolRunOpen) return false;
  if (state.status === "error") {
    return state.toolRunOpen ? Math.min(MAX_POLL_MS, POLL_MS * 2 ** state.consecutiveFailures) : false;
  }
  return POLL_MS;
}

const IMAGE_CLASS = "mt-2 max-h-56 w-auto max-w-full rounded-md border border-line bg-sunken";

const OUTCOME_COPY: Record<BrowserErrandOutcome, string> = {
  done: "The errand is done.",
  stopped: "You stopped the errand.",
  declined: "You declined a step, so the errand ended.",
  expired: "A step was never approved, so the errand ended.",
  failed: "The errand could not finish.",
  step_limit: "The errand reached its step limit before it finished.",
  time_limit: "The errand ran out of time before it finished.",
  window_closed: "The browser window was closed, so the errand ended.",
};

const OUTCOMES = new Set<string>(Object.keys(OUTCOME_COPY));
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The status the Gateway can no longer give (after a restart), read back from the tool run's own result. */
function statusFromResult(toolRunId: string, result: Record<string, unknown>): BrowserErrandStatus | undefined {
  const saved = result.research as BrowserErrandStatus["research"];
  const research = saved?.version === 1 && Array.isArray(saved.findings) ? saved : undefined;
  const outcome = text(result.outcome) ?? (research?.partial ? "failed" : undefined);
  if (!outcome || !OUTCOMES.has(outcome)) return undefined;
  const finalAttachmentId = text(result.finalScreenshotAttachmentId);
  const summary = text(result.summary);
  return {
    errandId: "",
    research,
    toolRunId,
    state: "finished",
    stepCount: count(result.steps) ?? 0,
    stepText: "",
    modelRequests: count(result.modelRequests) ?? 0,
    outcome: outcome as BrowserErrandOutcome,
    ...(finalAttachmentId ? { finalAttachmentId } : {}),
    ...(summary ? { summary } : {}),
  };
}

const HAND_OVER_COPY: Record<NonNullable<BrowserErrandStatus["handOverReason"]>, string> = {
  bot_check:
    "Paused: the site wants to check you're a person. Clear it here or in the browser window, then hand it back, or press Stop.",
  sign_in:
    "Paused: the site needs you to sign in. Sign in in the browser window, then press Hand back there, or press Stop.",
};

/** What a running errand is doing, or what it is waiting on you for. */
export function liveStepCopy(view: BrowserErrandStatus): string {
  if (view.state === "waiting_on_you") {
    return view.handOverReason
      ? HAND_OVER_COPY[view.handOverReason]
      : "Waiting for your decision before the next step.";
  }
  if (view.state === "taken_over") return "Paused so you can use the browser window.";
  return view.stepText || "Getting started…";
}

/**
 * A `browser.errand` run inside a reply: the live step, the latest picture of the browser window and a Stop button
 * while the errand runs, then its answer, final picture and request count once it has finished. The Gateway's status
 * is the truth while it holds the errand; the tool run's own result stands in once it does not. The card is polled every
 * 2 s, so none of its text is a live region: a screen reader would hear every step.
 */
export function ChatBrowserErrandCard(props: {
  sessionId?: string;
  toolRunId: string;
  /** The tool run's result, once it has one. */
  fallbackResult?: Record<string, unknown>;
  /** Whether the tool run is still going (started, or waiting on an approval). */
  toolRunOpen?: boolean;
  /** Re-reads the thread and Chat's approval queue. */
  onApprovalWaiting?: () => void;
  /** The approval Chat shows now. */
  shownApprovalId?: () => string | undefined;
}) {
  const { toolRunId, fallbackResult, toolRunOpen = false, onApprovalWaiting, shownApprovalId } = props;
  const queryClient = useQueryClient();
  const queryKey = ["browser-errands", "status", toolRunId] as const;
  const failures = useRef(0);
  const recoveryWarningId = useId();
  const actionErrorId = useId();
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      try {
        const status = await fetchBrowserErrandStatus(toolRunId, { signal });
        failures.current = 0;
        return status;
      } catch (error) {
        failures.current += 1;
        throw error;
      }
    },
    staleTime: 0,
    // One read per poll, so the backoff below is the only retry.
    retry: false,
    // Polls until the errand finishes. A tool run that already ended stops asking once the Gateway has nothing on it.
    refetchInterval: (current) =>
      errandPollInterval({
        data: current.state.data,
        status: current.state.status,
        consecutiveFailures: failures.current,
        toolRunOpen,
      }),
  });
  const fromResult =
    fallbackResult && (!toolRunOpen || fallbackResult.outcome)
      ? statusFromResult(toolRunId, fallbackResult)
      : undefined;
  // A failed read keeps TanStack's last data, which may still say Running: the tool run's result wins then, and with
  // no result the read error is shown rather than a stale status.
  const lastStatus = query.data;
  const view = query.isError
    ? (fromResult ?? (lastStatus?.state === "finished" ? lastStatus : undefined))
    : (lastStatus ?? fromResult);
  // A step approval comes from the errand, not the reply's stream, so Chat learns of it only by asking: at once for each
  // new approval, then now and then until Chat shows it, in case a read failed.
  const waitingApprovalId = view?.state === "waiting_on_you" ? view.pendingApprovalId : undefined;
  const announceWaiting = useRef(onApprovalWaiting);
  announceWaiting.current = onApprovalWaiting;
  const readShown = useRef(shownApprovalId);
  readShown.current = shownApprovalId;
  useEffect(() => {
    if (!waitingApprovalId) return;
    announceWaiting.current?.();
    const timer = setInterval(() => {
      if (readShown.current?.() !== waitingApprovalId) announceWaiting.current?.();
    }, WAITING_REANNOUNCE_MS);
    return () => clearInterval(timer);
  }, [waitingApprovalId]);
  const [stopError, setStopError] = useState<string>();
  const stop = useMutation({
    mutationFn: (errandId: string) => stopBrowserErrand(errandId),
    onMutate: () => setStopError(undefined),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey }),
    onError: (error) => setStopError(describeApiError(error).summary),
  });

  const [remoteOpen, setRemoteOpen] = useState(false);

  const finish = useMutation({
    mutationFn: (id: string) => finishBrowserErrand(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey }),
  });
  const resume = useMutation({
    mutationFn: (session: string) => continueBrowserResearch(session, toolRunId),
    onSuccess: () => onApprovalWaiting?.(),
  });
  const eligible = useQuery({
    queryKey: ["browser-errands", "continue", props.sessionId, toolRunId],
    enabled:
      !!props.sessionId &&
      view?.state === "finished" &&
      !!view.research?.partial &&
      !toolRunOpen &&
      !fallbackResult?.researchContinued,
    retry: false,
    queryFn: ({ signal }) => canContinueBrowserResearch(props.sessionId!, toolRunId, signal),
  });
  const stopTarget = view ?? lastStatus;
  const stopButton =
    stopTarget?.errandId && stopTarget.state !== "finished" ? (
      <Button size="sm" disabled={stop.isPending} onClick={() => stop.mutate(stopTarget.errandId)}>
        {stop.isPending ? "Stopping…" : "Stop"}
      </Button>
    ) : null;
  // The panel belongs to one pause: once that pause ends it closes, so a later bot check starts with it closed.
  const pausedOnBotCheck = view?.state === "waiting_on_you" && view.handOverReason === "bot_check";
  useEffect(() => {
    if (!pausedOnBotCheck) setRemoteOpen(false);
  }, [pausedOnBotCheck]);
  if (!view) {
    if (query.isError) {
      return (
        <section aria-label="Browser errand" className="mt-3 border-t border-line-subtle pt-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-status-failed">{describeApiError(query.error).summary}</p>
            {stopButton}
          </div>
          {stopError ? <p className="mt-2 text-xs text-status-failed">{stopError}</p> : null}
        </section>
      );
    }
    return query.isPending || toolRunOpen ? (
      <p className="mt-3 text-xs text-fg-muted">Starting the browser errand…</p>
    ) : null;
  }

  const research = view.research;
  const partial = research?.partial === true && research.findings.length > 0;
  const presentation = presentBrowserErrand(view.state, view.outcome, partial);
  const finished = view.state === "finished";
  const answer = fallbackResult && view.outcome === "done" ? text(fallbackResult.answer) : undefined;
  const resultText =
    answer ?? view.summary ?? text(fallbackResult?.summary) ?? (view.outcome ? OUTCOME_COPY[view.outcome] : undefined);
  const requests = Math.max(view.modelRequests, count(fallbackResult?.modelRequests) ?? 0);
  const imageId = finished
    ? (view.finalAttachmentId ?? text(fallbackResult?.finalScreenshotAttachmentId))
    : view.thumbnailAttachmentId;
  // Only a bot-check pause can be cleared from here; the Gateway refuses remote input at any other time.
  const remoteAvailable = view.state === "waiting_on_you" && view.handOverReason === "bot_check" && !!view.errandId;
  const remoteShown = remoteOpen && remoteAvailable;

  return (
    <section aria-label="Browser errand" className="mt-3 border-t border-line-subtle pt-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe aria-hidden="true" className="size-4 text-fg-muted" />
          <h3 className="font-semibold text-fg">Browser errand</h3>
          <StatusBadge status={presentation} />
        </div>
        {stopButton}
      </div>
      {finished ? (
        resultText ? (
          <p className="mt-2 whitespace-pre-wrap text-fg-secondary">{resultText}</p>
        ) : null
      ) : (
        <>
          <p className="mt-2 text-fg-secondary">{liveStepCopy(view)}</p>
          {remoteAvailable && !remoteShown ? (
            <div className="mt-2.5">
              <Button size="sm" variant="primary" onClick={() => setRemoteOpen(true)}>
                Clear it here
              </Button>
            </div>
          ) : null}
          {remoteShown ? (
            <Suspense fallback={<p className="mt-3 text-xs text-fg-muted">Opening the errand's page…</p>}>
              <ChatBrowserErrandRemotePanel
                errandId={view.errandId}
                onClose={() => setRemoteOpen(false)}
                onPauseEnded={() => {
                  setRemoteOpen(false);
                  void queryClient.invalidateQueries({ queryKey });
                }}
              />
            </Suspense>
          ) : null}
          {view.stepCount > 0 ? (
            <p className="mt-1 text-xs text-fg-muted">
              Step {view.stepCount}
              {research
                ? ` of ${research.stepLimit} · ${plural(research.pages, "page")} checked · ${plural(research.findings.length, "finding")}`
                : null}
            </p>
          ) : null}
        </>
      )}
      {imageId && !remoteShown ? (
        <AttachmentImage
          attachmentId={imageId}
          alt={finished ? "Final view of the browser window" : "Latest view of the browser window"}
          className={IMAGE_CLASS}
        />
      ) : null}
      {research ? (
        <div className="mt-2 min-w-0 space-y-2 text-fg-secondary">
          {!finished && research.reason ? <p className="text-xs text-fg-muted">{research.reason}</p> : null}
          {research.best?.subtotal !== undefined ? (
            <p className="font-semibold text-fg">
              Best observed subtotal · {research.best.currency} {research.best.subtotal.toFixed(2)}
              <span className="block text-xs font-normal text-fg-muted">
                Includes listed shipping. Taxes and other charges may apply.
              </span>
            </p>
          ) : null}
          {research.findings.length ? (
            <details>
              <summary
                aria-describedby={research.saveFailed ? recoveryWarningId : undefined}
                className="cursor-pointer text-accent focus-visible:outline"
              >
                View results ({research.findings.length})
              </summary>
              <ul className="divide-y divide-line-subtle">
                {research.findings.map((f) => (
                  <li
                    key={[f.source, f.subject, f.seller, f.step, f.fact, f.price].join("|")}
                    className="break-words py-2"
                  >
                    <strong className="text-fg">{f.subject}</strong> · {f.seller} {f.source} {f.condition}
                    <p>
                      {f.fact}
                      {f.price !== undefined
                        ? ` · ${f.currency} ${f.price.toFixed(2)} · ${f.shipping === undefined ? "Shipping unknown" : "Shipping " + f.shipping.toFixed(2)}`
                        : null}
                      {f.fees !== undefined ? ` · Fees ${f.fees.toFixed(2)}` : null}
                      {f.stock === "unavailable" ? " · Unavailable" : null}
                      {f.conflict ? " · Conflicting information" : null}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {research.saveFailed ? <p id={recoveryWarningId}>Some findings could not be saved for recovery.</p> : null}
          {view.errandId && view.state === "running" ? (
            <Button
              size="sm"
              aria-describedby={finish.isError ? actionErrorId : undefined}
              loading={finish.isPending}
              disabled={finish.isSuccess || research.finishing || stop.isPending}
              onClick={() => finish.mutate(view.errandId)}
            >
              {finish.isPending || finish.isSuccess || research.finishing
                ? "Finishing…"
                : "Finish with current results"}
            </Button>
          ) : null}
          {finished &&
          partial &&
          !toolRunOpen &&
          props.sessionId &&
          eligible.data === true &&
          !eligible.isError &&
          !fallbackResult?.researchContinued &&
          view.outcome !== "declined" &&
          view.outcome !== "expired" ? (
            <Button
              size="sm"
              aria-describedby={resume.isError ? actionErrorId : undefined}
              loading={resume.isPending}
              disabled={resume.isSuccess}
              onClick={() => resume.mutate(props.sessionId!)}
            >
              {resume.isPending ? "Starting research…" : resume.isSuccess ? "Research requested" : "Continue research"}
            </Button>
          ) : null}
          {(finish.error && !finished) || resume.error ? (
            <p id={actionErrorId}>{describeApiError(resume.error ?? finish.error).summary}</p>
          ) : null}
        </div>
      ) : null}
      {finished && requests > 0 ? (
        <p className="mt-2 text-xs text-fg-muted">{plural(requests, "model request")}</p>
      ) : null}
      {stopError ? <p className="mt-2 text-xs text-status-failed">{stopError}</p> : null}
    </section>
  );
}

/** One card for each browser.errand run in a turn. */
export function ChatBrowserErrandCards({
  toolRuns,
  approvals,
}: {
  toolRuns: readonly ChatToolRunRecord[];
  /** Chat's approval refresh, and the approval it shows now. */
  approvals?: { onRefreshThread(): void; shownApprovalId(): string | undefined };
}) {
  return toolRuns
    .filter((run) => run.toolName === "browser.errand")
    .map((run) => (
      <ChatBrowserErrandCard
        key={run.toolRunId}
        sessionId={run.sessionId}
        toolRunId={run.toolRunId}
        fallbackResult={run.result}
        toolRunOpen={run.status === "started" || run.status === "approval_required"}
        onApprovalWaiting={approvals?.onRefreshThread}
        shownApprovalId={approvals?.shownApprovalId}
      />
    ));
}
