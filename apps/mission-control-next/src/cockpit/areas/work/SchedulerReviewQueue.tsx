import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  dismissCronReviewQueueItem,
  fetchCronReviewQueue,
  retryCronReviewQueueItem,
} from "@goatcitadel/mission-control-shared/api/cron";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { fetchSettings } from "@goatcitadel/mission-control-shared/api/settings";
import type { CronReviewItem } from "@goatcitadel/contracts";
import { queryKeys } from "../../data/query-keys";
import { cn } from "../../lib/cn";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { DisclosureSummary } from "../../ui/DisclosureSummary";
import { restoreFocusAfterClose } from "../../ui/focus-return";
import { FeatureOffNotice, listedFeatureFlag } from "../settings/FeatureOffNotice";
import { SchedulerReviewItem, needsReview, reviewOutcome, type ReviewAction } from "./SchedulerReviewItem";

const QUEUE_LIMIT = 200;
const LIST_POLL_MS = 60_000;
/** Nothing reports that a run began to wait, so a retry under way is looked at more often. */
const RETRY_POLL_MS = 5_000;
// Under the schedules topic, so cron realtime signals refresh it with the schedule list.
const QUEUE_KEY = [...queryKeys.schedules(), "review-queue"];

type ReviewQueue = { items: CronReviewItem[] };

// The Gateway answers 409 when the review queue is switched off (or cannot be listed); that is not an empty queue.
const statusOf = (error: unknown) =>
  error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;

/**
 * The queue names what stands in the way of a retry, and says when a schedule may have run although nobody can tell how
 * it went. The guard against repeated requests answers 409 too.
 */
function describeRefusal(error: unknown): string {
  const { category, summary } = describeApiError(error);
  const { error: reason, details } = ((isApiRequestError(error) && error.body) || {}) as {
    error?: unknown;
    details?: { mutationCommitted?: unknown };
  };
  if (typeof reason !== "string") return summary;
  const named = category === "conflict" && !reason.includes("Idempotency-Key");
  return named || details?.mutationCommitted === true ? reason : summary;
}

/** Runs the scheduler flagged for follow-up, to retry or dismiss. Finished ones stay behind a disclosure. */
export function SchedulerReviewQueue({
  scheduleName,
}: {
  /** Names a job from the already-loaded schedule list; the queue spans every workspace. */
  scheduleName?: (jobId: string) => string | undefined;
} = {}) {
  const client = useQueryClient();
  const section = useRef<HTMLElement>(null);
  const list = useRef<HTMLUListElement>(null);
  /** The row the keyboard is in, so it keeps its place when that row's buttons, or the row itself, go away. */
  const place = useRef<{ row: Element; index: number } | null>(null);
  const [acting, setActing] = useState<Readonly<Record<string, ReviewAction>>>({});
  const [handled, setHandled] = useState<{ item: CronReviewItem; problem?: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // The Gateway refuses the queue (409) while `cronReviewQueueV1Enabled` is off, so read the flag first and only
  // request the queue when it is on. Classic never hits this: its timeline is gated server-side.
  const settings = useQuery({ queryKey: ["work", "schedules-settings"], queryFn: () => fetchSettings() });
  const enabled = settings.data?.features.cronReviewQueueV1Enabled === true && !settings.isError;
  const queue = useQuery<ReviewQueue>({
    queryKey: QUEUE_KEY,
    queryFn: () => fetchCronReviewQueue(QUEUE_LIMIT),
    enabled,
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => item.status === "retrying") ? RETRY_POLL_MS : LIST_POLL_MS,
  });
  // A disabled query keeps its cached data and error, so everything shown below the callouts follows `enabled`.
  const items = enabled ? (queue.data?.items ?? []) : [];
  const isOpen = (item: CronReviewItem) => needsReview(item) || Boolean(acting[item.itemId]);
  // The Gateway lists the latest change first. In that order a retried item would jump away from under the pointer.
  const open = items.filter(isOpen).sort((one, other) => other.createdAt.localeCompare(one.createdAt));
  const finished = items.filter((item) => !isOpen(item));

  useEffect(() => {
    const left = place.current;
    if (!left || (document.activeElement && document.activeElement !== document.body)) return;
    place.current = null;
    const rows = list.current?.children ?? [];
    const target = left.row.isConnected
      ? left.row
      : (rows[left.index] ?? rows[rows.length - 1] ?? section.current?.querySelector("summary") ?? null);
    restoreFocusAfterClose(target as HTMLElement | null, section.current);
  });

  // Refresh re-reads the flag owner first; a cached `true` may be stale, and the queue is only requested
  // when the fresh snapshot still reports it on, so a just-disabled flag never produces the 409.
  const refresh = async () => {
    setRefreshing(true);
    const fresh = await settings.refetch();
    // A failed refetch keeps the cached data, so a stale `true` must not request the queue.
    if (fresh.isSuccess && fresh.data?.features.cronReviewQueueV1Enabled === true) await queue.refetch();
    setRefreshing(false);
  };

  const act = async (item: CronReviewItem, action: ReviewAction) => {
    const { itemId } = item;
    setHandled(null);
    setActing((current) => ({ ...current, [itemId]: action }));
    let answer = item;
    let problem: string | undefined;
    try {
      answer = await (action === "retry" ? retryCronReviewQueueItem(itemId) : dismissCronReviewQueueItem(itemId));
      client.setQueryData<ReviewQueue>(
        QUEUE_KEY,
        (data) => data && { ...data, items: data.items.map((entry) => (entry.itemId === itemId ? answer : entry)) },
      );
    } catch (error) {
      problem = describeRefusal(error);
      // Without an answer only the queue can tell what became of the item.
      await client.invalidateQueries({ queryKey: QUEUE_KEY });
    }
    setActing(({ [itemId]: _done, ...rest }) => rest);
    setHandled({ item: answer, problem });
    void client.invalidateQueries({ queryKey: queryKeys.schedules() });
  };

  const nameOf = (item: CronReviewItem) => scheduleName?.(item.jobId);
  const latest = handled && (items.find(({ itemId }) => itemId === handled.item.itemId) ?? handled.item);
  // An item that has changed since says itself what became of it.
  const unchanged = latest?.updatedAt === handled?.item.updatedAt || (latest && !reviewOutcome(latest));
  const problem = unchanged ? handled?.problem : undefined;
  return (
    <section
      ref={section}
      aria-label="Scheduler review"
      className="grid min-w-0 gap-3 border-t border-line-subtle pt-4"
    >
      <div>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-fg">Scheduler review</h2>
            <p className="text-sm text-fg-secondary">
              Scheduled runs that need a look, across all workspaces. Retry runs the schedule again now. Dismiss an item
              you dealt with another way.
            </p>
          </div>
          {enabled ? (
            <Button size="sm" loading={refreshing} loadingLabel="Refreshing…" onClick={() => void refresh()}>
              Refresh
            </Button>
          ) : null}
        </div>
        {/* An item that is still listed shows this itself, next to the button that was used. */}
        <p
          role="status"
          className={cn(
            "text-sm font-medium wrap-anywhere text-fg",
            open.some((item) => item.itemId === latest?.itemId) ? "sr-only" : "mt-2 empty:mt-0",
          )}
        >
          {latest ? `${nameOf(latest) ?? "A scheduled job"}: ${problem ?? reviewOutcome(latest)}` : null}
        </p>
      </div>
      {settings.isPending || (enabled && queue.isPending) ? (
        <p role="status" className="text-sm text-fg-muted">
          {settings.isPending ? "Checking scheduler review availability…" : "Reading the review queue…"}
        </p>
      ) : null}
      {settings.isError ? (
        <Callout tone="error">
          Scheduler review availability is unknown. {describeApiError(settings.error).summary}
        </Callout>
      ) : null}
      {settings.isSuccess && !enabled ? (
        <FeatureOffNotice flag="cronReviewQueueV1Enabled" tone="warning">
          Scheduler review is turned off on this installation, so no review items can be shown.
        </FeatureOffNotice>
      ) : null}
      {enabled && queue.isError && listedFeatureFlag(queue.error) === "cronReviewQueueV1Enabled" ? (
        <FeatureOffNotice flag="cronReviewQueueV1Enabled" tone="warning">
          Scheduler review is turned off on this installation, so no review items can be shown.
        </FeatureOffNotice>
      ) : null}
      {enabled && queue.isError && listedFeatureFlag(queue.error) !== "cronReviewQueueV1Enabled" ? (
        <Callout tone={statusOf(queue.error) === 409 ? "warning" : "error"}>
          {statusOf(queue.error) === 409
            ? "Scheduler review is unavailable on this installation, so no review items can be shown."
            : describeApiError(queue.error).summary}
        </Callout>
      ) : null}
      {enabled && queue.isSuccess && !open.length ? (
        <p className="text-sm text-fg-muted">No scheduler review items need attention.</p>
      ) : null}
      {open.length ? (
        <ul
          ref={list}
          className="grid min-w-0 divide-y divide-line-subtle"
          onBlur={() => {
            place.current = null;
          }}
        >
          {open.map((item) => (
            <SchedulerReviewItem
              key={item.itemId}
              item={item}
              scheduleName={nameOf(item)}
              problem={item.itemId === latest?.itemId ? problem : undefined}
              acting={acting[item.itemId]}
              onAct={(action) => void act(item, action)}
              onFocusRow={(row) => {
                place.current = { row, index: [...(list.current?.children ?? [])].indexOf(row) };
              }}
            />
          ))}
        </ul>
      ) : null}
      {finished.length ? (
        <details className="min-w-0 border-t border-line-subtle pt-3">
          <DisclosureSummary className="cursor-pointer text-sm font-medium text-fg-secondary">
            Finished and dismissed ({items.length < QUEUE_LIMIT ? finished.length : `latest ${finished.length}`})
          </DisclosureSummary>
          <ul className="grid min-w-0 divide-y divide-line-subtle">
            {finished.map((item) => (
              <SchedulerReviewItem key={item.itemId} item={item} scheduleName={nameOf(item)} />
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
