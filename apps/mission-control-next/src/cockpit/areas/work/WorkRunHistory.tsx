import { WindowedRecordList } from "../../ui/WindowedRecordList";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { presentRunStatus } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { durableRunWorkspaceId } from "../../data/durable-run-scope";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { PageRefresh } from "../../ui/PageRefresh";
import { StatusBadge } from "../../ui/StatusBadge";
import { workRunTitle } from "./work-board";
import type { useWorkspaceDurableRuns } from "./useWorkspaceDurableRuns";
import { TimeText } from "../../ui/TimeText";
import { plural } from "@goatcitadel/mission-control-shared/content/format";

export function WorkRunHistory({
  workspaceId,
  query,
}: {
  workspaceId: string;
  query: ReturnType<typeof useWorkspaceDurableRuns>;
}) {
  const runs =
    query.data?.pages.flatMap((page) => page.items).filter((run) => durableRunWorkspaceId(run) === workspaceId) ?? [];
  return (
    <section aria-labelledby="durable-history-heading" className="grid gap-3">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="durable-history-heading" className="text-base font-semibold text-fg">
            Runs
          </h2>
          <p className="text-sm text-fg-secondary">Saved run records for this workspace, newest created first.</p>
        </div>
        <PageRefresh live={!query.isError} busy={query.isFetching} onRefresh={() => void query.refetch()} />
      </header>
      {query.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading runs…
        </p>
      ) : null}
      {query.isError ? (
        <div role="alert" className="grid gap-2 text-sm text-status-failed">
          <p>
            {query.isFetchNextPageError ? "Older runs could not be loaded." : "Runs could not be refreshed."}{" "}
            {describeApiError(query.error).summary}
          </p>
          {runs.length > 0 ? <p>Previously loaded records remain visible; their status may have changed.</p> : null}
          <Button
            size="sm"
            disabled={query.isFetching}
            onClick={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
          >
            Try runs again
          </Button>
        </div>
      ) : null}
      {!query.isPending && !query.isError && runs.length === 0 ? (
        <EmptyState
          title="No saved runs returned"
          description="Runs without a recorded workspace binding are excluded."
        />
      ) : null}
      {runs.length > 0 ? (
        <>
          <p className="text-xs text-fg-muted">
            {plural(runs.length, "saved run")} loaded.{" "}
            {query.hasNextPage ? "Older runs are available." : "End of saved run history."}
          </p>
          <WindowedRecordList items={runs} itemKey={(run) => run.runId} label="Run history" ordered>
            {(run) => (
              <article className="border-b border-line-subtle pb-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <p className="text-sm font-medium text-fg">{workRunTitle(run)}</p>
                  <StatusBadge status={presentRunStatus(run.status)} />
                </div>
                <p className="mt-1 text-xs text-fg-muted">
                  <TimeText value={run.createdAt} prefix="Created" /> ·{" "}
                  <TimeText value={run.updatedAt} prefix="Updated" />
                </p>
                <NativeOwnerLink
                  scope={[workspaceId, run.runId]}
                  href={`/work/runs/${encodeURIComponent(run.runId)}`}
                  className="mt-2 inline-block text-sm font-medium text-accent hover:underline"
                >
                  Open run record
                  <span className="sr-only">: {workRunTitle(run)}</span>
                </NativeOwnerLink>
              </article>
            )}
          </WindowedRecordList>
        </>
      ) : null}
      {query.hasNextPage ? (
        <Button
          size="sm"
          className="justify-self-start"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? "Loading older runs…" : "Load older runs"}
        </Button>
      ) : null}
    </section>
  );
}
