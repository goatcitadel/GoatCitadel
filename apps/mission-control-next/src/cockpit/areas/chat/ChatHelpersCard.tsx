import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatHelper, ChatHelpersResponse } from "@goatcitadel/contracts";
import { fetchChatHelpers, stopChatFanout, stopChatHelper } from "@goatcitadel/mission-control-shared/api/chat";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";

const POLL_MS = 3_000;

/** The helpers one reply started, until what they found is in the chat. */
export function ChatHelpersCard({
  sessionId,
  invocationId,
  readOnly,
  onRefreshThread,
}: {
  sessionId: string;
  invocationId: string;
  readOnly: boolean;
  /** Re-reads the thread and Chat's approval queue, returning whether both reads succeeded. */
  onRefreshThread: () => Promise<boolean>;
}) {
  const client = useQueryClient();
  const queryKey = ["chat", "helpers", sessionId, invocationId];
  const query = useQuery<ChatHelpersResponse>({
    queryKey,
    queryFn: () => fetchChatHelpers(sessionId),
    staleTime: 0,
    refetchInterval: ({ state }) => (state.data && state.data.group?.invocationId !== invocationId ? false : POLL_MS),
  });
  const stop = useMutation({
    mutationFn: async (index?: number) => {
      if (index === undefined) await stopChatFanout(sessionId, invocationId);
      else await stopChatHelper(sessionId, invocationId, index);
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const group = query.data?.group?.invocationId === invocationId ? query.data.group : null;
  const title = useRef<HTMLParagraphElement>(null);

  // The results are in the chat, or a helper asked for something: Chat may not have heard yet.
  const phase = !query.data
    ? "loading"
    : !group
      ? "posted"
      : group.helpers.some((helper) => helper.status === "needs_approval")
        ? "needs_approval"
        : "working";
  const lastPhase = useRef<typeof phase>("loading");
  useEffect(() => {
    const before = lastPhase.current;
    lastPhase.current = phase;
    if (phase === "needs_approval" && before !== phase) void onRefreshThread();
  }, [phase, onRefreshThread]);
  // Cache success per group so a group that ended without a message does not refresh on every mount.
  useQuery({
    queryKey: ["chat", "helpers-caught-up", sessionId, invocationId],
    queryFn: async () => {
      if (!(await onRefreshThread())) throw new Error("Could not refresh the conversation.");
      return true;
    },
    enabled: phase === "posted",
    staleTime: Infinity,
    retry: 2,
    retryDelay: POLL_MS,
  });

  const unchecked = query.isError ? (
    <p role="alert" className="mt-2 text-sm text-fg-muted wrap-anywhere">
      Could not check on the helpers. {describeApiError(query.error).summary}
      {group ? " This is the last reading." : null}
    </p>
  ) : null;
  if (!group) return unchecked;
  const working = group.helpers.filter(isWorking).length;
  const stopHelpers = (index?: number) => {
    // The pressed button goes away with its helper.
    title.current?.focus({ preventScroll: true });
    stop.mutate(index);
  };
  return (
    <section
      aria-label="Helpers"
      className="mt-3 max-w-3xl min-w-0 border-y border-line py-2 text-sm text-fg-secondary"
    >
      <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-2">
        <p ref={title} tabIndex={-1} className="rounded-sm font-medium text-fg focus-visible:outline-2">
          {working ? `${plural(working, "helper")} working` : "Helpers finished"}
        </p>
        {working && !readOnly ? (
          <Button size="sm" disabled={stop.isPending} onClick={() => stopHelpers()}>
            Stop all
          </Button>
        ) : null}
      </div>
      <ul className="divide-y divide-line-subtle">
        {group.helpers.map((helper) => (
          <li key={helper.index} className="flex min-h-10 min-w-0 flex-wrap items-center justify-between gap-2 py-1">
            <p className="min-w-0 flex-1 basis-48 wrap-anywhere">
              <span className="text-fg">{helper.label}</span> · {helperDetail(helper, query.dataUpdatedAt)}
            </p>
            <div className="flex shrink-0 items-center gap-3">
              {helper.runId ? (
                <NativeOwnerLink
                  href={`/work/runs/${encodeURIComponent(helper.runId)}`}
                  scope={helper.runId}
                  aria-label={`Open ${helper.label}`}
                >
                  Open
                </NativeOwnerLink>
              ) : null}
              {helper.runId && isWorking(helper) && !readOnly ? (
                <Button
                  size="sm"
                  aria-label={`Stop ${helper.label}`}
                  disabled={stop.isPending}
                  onClick={() => stopHelpers(helper.index)}
                >
                  Stop
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {unchecked}
      {working ? null : <p className="pb-1">What they found is posted here once the chat is free.</p>}
      {stop.isError ? (
        <p role="alert" className="pb-1 text-status-failed wrap-anywhere">
          {describeStopProblem(stop.error, stop.variables)}
        </p>
      ) : null}
    </section>
  );
}

/** Stopping the group answers with a conflict only while a helper is left, which the Gateway then stops by itself. */
function describeStopProblem(error: unknown, index: number | undefined): string {
  const problem = describeApiError(error);
  return index === undefined && problem.category === "conflict"
    ? "Some helpers could not be stopped yet. GoatCitadel keeps trying."
    : problem.summary;
}

function isWorking(helper: ChatHelper): boolean {
  return helper.status === "working" || helper.status === "needs_approval";
}

function helperDetail(helper: ChatHelper, now: number): string {
  if (helper.status === "done") return "done";
  if (helper.status === "failed") return "failed";
  if (helper.status === "stopped") return "stopped";
  if (helper.status === "needs_approval") return "needs your approval";
  const minutes = Math.floor((now - Date.parse(helper.startedAt)) / 60_000);
  return [
    minutes >= 1 ? `${minutes} min` : "just started",
    helper.pagesRead ? `read ${plural(helper.pagesRead, "page")}` : "working",
  ].join(" · ");
}
