import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentRunDetail } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { formatDuration } from "@goatcitadel/mission-control-shared/content/format";
import { useModelLabel } from "../../../data/use-model-label";
import { presentErrorText } from "../../../lib/present-error";
import { AreaHeader } from "../../../ui/AreaHeader";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { EmptyState } from "../../../ui/EmptyState";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { Section } from "../../../ui/Section";
import { StatusBadge } from "../../../ui/StatusBadge";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { TimeText } from "../../../ui/TimeText";
import { TestApproval } from "../testing/TestApproval";
import { agentHref, testRunHref } from "../agents-links";
import { activityKeys, agentRunQuery, isGoingOn } from "./activity-queries";
import { agentName, describeOrigin, describeToolCall, runCost, runStatus, runTokens } from "./activity-words";
import { RunRating } from "./RunRating";

/** One run: what it was asked, what it did, what it used, and where to read all of it. */
export function RunPage({ executionId, workspaceId }: { executionId: string; workspaceId: string }) {
  const query = useQuery(agentRunQuery(workspaceId, executionId));
  if (query.data)
    return <OpenRun run={query.data} workspaceId={workspaceId} stale={query.isError ? query.error : undefined} />;
  return (
    <>
      <AreaHeader title="Run" />
      {query.isError ? (
        <EmptyState
          tone="error"
          title="This run couldn't be opened"
          description={describeApiError(query.error).summary}
          action={<Button onClick={() => void query.refetch()}>Try again</Button>}
        />
      ) : (
        <p className="text-sm text-fg-muted">Opening the run…</p>
      )}
    </>
  );
}

function OpenRun({ run, workspaceId, stale }: { run: AgentRunDetail; workspaceId: string; stale?: unknown }) {
  const model = useModelLabel(run.providerId, run.model, Boolean(run.model));
  const client = useQueryClient();
  const approvalId = run.tools.find((call) => call.approvalId)?.approvalId;
  const failure = run.error ? presentErrorText(run.error) : undefined;
  const ended = !isGoingOn(run);
  const facts = [
    ["Agent", `${agentName(run)}, version ${run.revision}`],
    ["Started by", describeOrigin(run.origin)],
    ["Started", run.startedAt ? <TimeText value={run.startedAt} absolute /> : "Not yet"],
    ["Time", run.durationMs === undefined ? (ended ? "Unknown" : "Not finished") : formatDuration(run.durationMs)],
    ["Model", run.model ? model : "Unknown"],
    ["Cost", runCost(run) ?? "Nothing yet"],
    ["Tokens", runTokens(run)],
    ["Skills", run.skills.length ? run.skills.map((id) => id.slice(id.lastIndexOf(":") + 1)).join(", ") : "None used"],
  ] as const;
  return (
    <>
      <AreaHeader
        title={`${agentName(run)}'s run`}
        description={
          <>
            {describeOrigin(run.origin)}, <TimeText value={run.createdAt} />
          </>
        }
        actions={
          run.testId ? (
            <NativeOwnerLink href={testRunHref(run.testId)} scope={run.executionId}>
              Open the test
            </NativeOwnerLink>
          ) : run.sessionId ? (
            <NativeOwnerLink href={`/chat?sessionId=${encodeURIComponent(run.sessionId)}`} scope={run.executionId}>
              Open conversation
            </NativeOwnerLink>
          ) : null
        }
      >
        <StatusBadge status={runStatus(run.status)} />
      </AreaHeader>
      {stale ? (
        <Callout announce={false} tone="warning">
          This may be out of date. {describeApiError(stale).summary}
        </Callout>
      ) : null}
      {approvalId ? (
        <TestApproval
          approvalId={approvalId}
          workspaceId={workspaceId}
          label={agentName(run)}
          onDecided={() => void client.invalidateQueries({ queryKey: activityKeys.run(workspaceId, run.executionId) })}
        />
      ) : run.status === "needs_you" ? (
        <Callout announce={false} tone="warning">
          It is waiting for you. Open the conversation to answer.
        </Callout>
      ) : null}
      {failure ? (
        <Callout announce={false} tone="error">
          {failure.summary}
          {failure.detail ? <TechnicalDetails>{failure.detail}</TechnicalDetails> : null}
        </Callout>
      ) : null}
      <Section title="What it was asked">
        <p className="max-h-80 max-w-prose overflow-auto text-base whitespace-pre-wrap text-fg wrap-anywhere">
          {run.request ?? run.assignment ?? "That message is no longer saved."}
        </p>
      </Section>
      <Section title="What it did">
        {run.tools.length ? (
          <ol className="divide-y divide-line-subtle border-y border-line-subtle text-sm">
            {run.tools.map((call, index) => (
              <li key={index} className="flex flex-wrap gap-x-3 gap-y-0.5 py-2">
                <code className="text-fg wrap-anywhere">{call.toolName}</code>
                <span className="min-w-0 text-fg-secondary wrap-anywhere">{describeToolCall(call)}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm text-fg-secondary">{ended ? "It used no tools." : "It has used no tools so far."}</p>
        )}
      </Section>
      <Section title="Details">
        <dl className="grid gap-1 text-sm">
          {facts.map(([term, value]) => (
            <div key={term} className="flex gap-3">
              <dt className="w-20 shrink-0 text-fg-muted">{term}</dt>
              <dd className="min-w-0 text-fg tabular-nums wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
        {run.agentName ? (
          <NativeOwnerLink
            href={agentHref(run.agentId)}
            scope={run.executionId}
            className="mt-2 inline-block text-sm max-sm:py-3"
          >
            Open this agent
          </NativeOwnerLink>
        ) : null}
      </Section>
      {run.origin === "test" || !ended || run.status === "no_record" ? null : (
        <RunRating run={run} workspaceId={workspaceId} />
      )}
    </>
  );
}
