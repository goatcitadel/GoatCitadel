import { useInfiniteQuery } from "@tanstack/react-query";
import type { AgentActivityTotals, AgentRun } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { formatDuration } from "@goatcitadel/mission-control-shared/content/format";
import { useModelLabel } from "../../../data/use-model-label";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { cn } from "../../../lib/cn";
import { AreaHeader, AreaParentProvider } from "../../../ui/AreaHeader";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { EmptyState } from "../../../ui/EmptyState";
import { MetricList } from "../../../ui/MetricList";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { PageRefresh } from "../../../ui/PageRefresh";
import { StatusBadge } from "../../../ui/StatusBadge";
import { TimeText } from "../../../ui/TimeText";
import { AgentIconTile } from "../AgentIconTile";
import { agentLook } from "../agent-view";
import { oneLine } from "../testing/test-words";
import { ActivityFilters } from "./ActivityFilters";
import { activityHref, isNarrowed, readActivityView, type ActivityView } from "./activity-filters";
import { activityQuery } from "./activity-queries";
import { agentName, describeOrigin, describeTotals, runCost, runStatus, runTokens, totalCost } from "./activity-words";
import { RunPage } from "./RunPage";

/** The Activity tab: what each agent worked on, or one run and what it did. */
export function ActivityPage({ workspaceId }: { workspaceId: string }) {
  const { search, navigate } = useCockpitRoute();
  const params = new URLSearchParams(search);
  const runId = params.get("run");
  const view = readActivityView(params);
  return runId ? (
    <AreaParentProvider
      parent={{ id: "activity", label: "Activity", href: activityHref(view) }}
      navigate={(href) => navigate(href)}
    >
      <RunPage key={runId} executionId={runId} workspaceId={workspaceId} />
    </AreaParentProvider>
  ) : (
    <ActivityList key={workspaceId} view={view} workspaceId={workspaceId} />
  );
}

function ActivityList({ view, workspaceId }: { view: ActivityView; workspaceId: string }) {
  const { navigate } = useCockpitRoute();
  const query = useInfiniteQuery(activityQuery(workspaceId, view));
  const runs = query.data?.pages.flatMap(({ items }) => items) ?? [];
  /** Still what the filters before this change found. */
  const old = query.isPlaceholderData;
  const totals = query.data?.pages[0]?.totals;
  const change = (next: Partial<ActivityView>) => navigate(activityHref({ ...view, ...next }), { replace: true });
  return (
    <>
      <AreaHeader
        title="Activity"
        description="What each agent worked on, taken from saved run records."
        actions={<PageRefresh live={!query.isError} busy={query.isFetching} onRefresh={() => void query.refetch()} />}
      />
      <ActivityFilters
        view={view}
        workspaceId={workspaceId}
        options={query.data?.pages[0]?.options}
        onChange={change}
      />
      {query.isError ? (
        <Callout announce={false} tone="error">
          <span className="flex flex-wrap items-center gap-2">
            {describeApiError(query.error).summary}
            <Button size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </span>
        </Callout>
      ) : null}
      {query.isPending ? <p className="text-sm text-fg-muted">Reading what your agents did…</p> : null}
      {totals?.runs ? <Totals totals={totals} old={old} /> : null}
      {runs.length ? (
        <ul
          aria-label="Runs"
          aria-busy={old || undefined}
          className={cn("divide-y divide-line-subtle border-y border-line-subtle", old && "opacity-60")}
        >
          {runs.map((run) => (
            <RunRow key={run.executionId} run={run} href={activityHref(view, run.executionId)} />
          ))}
        </ul>
      ) : null}
      {query.data && !old && !runs.length ? (
        <EmptyState
          title="No runs match these filters."
          description={
            view.period === "all" && !isNarrowed(view)
              ? "Choose an agent for a chat, or ask for work to be handed to one, and it shows up here."
              : undefined
          }
          action={
            view.period === "all" && !isNarrowed(view) ? undefined : (
              <Button onClick={() => navigate(activityHref({ period: "all", tests: view.tests }), { replace: true })}>
                Show everything
              </Button>
            )
          }
        />
      ) : null}
      {query.hasNextPage && !old ? (
        <Button
          variant="ghost"
          className="w-fit"
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          Show older runs
        </Button>
      ) : null}
      <p className="max-w-prose text-sm text-fg-muted">
        “Finished” means the run ended normally. It doesn&apos;t mean the answer was right. Runs from before agents were
        recorded aren&apos;t linked to one, so they aren&apos;t counted.
      </p>
    </>
  );
}

function Totals({ totals, old }: { totals: AgentActivityTotals; old: boolean }) {
  const { tokensMissingRuns, helpful, notHelpful } = totals;
  const reported = totals.inputTokens + totals.outputTokens > 0 || !tokensMissingRuns;
  return (
    <div aria-busy={old || undefined} className={cn("grid gap-3", old && "opacity-60")}>
      <p className="text-base text-fg">{describeTotals(totals)}</p>
      <MetricList
        label="Totals for these runs"
        items={[
          { term: "Recorded cost", ...totalCost(totals) },
          {
            term: "Tokens",
            value: reported ? runTokens(totals) : "Unknown",
            hint: tokensMissingRuns && reported ? "Some weren't reported" : undefined,
          },
          { term: "Tool calls", value: totals.toolCalls.toLocaleString() },
          { term: "Approvals asked", value: totals.approvals.toLocaleString() },
          { term: "Ratings", value: helpful + notHelpful ? `${helpful} helpful, ${notHelpful} not` : "None yet" },
        ]}
      />
    </div>
  );
}

function RunRow({ run, href }: { run: AgentRun; href: string }) {
  const model = useModelLabel(run.providerId, run.model, Boolean(run.model));
  const facts = [
    run.model ? model : "",
    run.durationMs === undefined ? "" : formatDuration(run.durationMs),
    runCost(run) ?? "",
    run.rating ? (run.rating.rating === "helpful" ? "Rated helpful" : "Rated not helpful") : "",
  ].filter(Boolean);
  return (
    <li className="flex min-w-0 items-start gap-3 py-2.5 text-sm">
      <AgentIconTile {...agentLook({ ...run, isBuiltin: run.isBuiltin ?? false })} small />
      <div className="min-w-0 flex-1">
        <NativeOwnerLink
          href={href}
          scope={run.executionId}
          className="block max-w-full font-medium text-fg wrap-anywhere hover:underline max-sm:min-h-11"
        >
          <span className="line-clamp-2">{run.assignment ? oneLine(run.assignment) : "Assignment not saved"}</span>
        </NativeOwnerLink>
        <p className="text-fg-secondary wrap-anywhere">
          {agentName(run)} · {describeOrigin(run.origin)} · <TimeText value={run.createdAt} />
        </p>
        {facts.length ? (
          <ul className="flex flex-wrap gap-x-3 text-fg-muted tabular-nums">
            {facts.map((fact) => (
              <li key={fact} className="wrap-anywhere">
                {fact}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <StatusBadge status={runStatus(run.status)} className="shrink-0" />
    </li>
  );
}
