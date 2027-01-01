import { useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { AgentTestCase, AgentTestRunSummary } from "@goatcitadel/contracts";
import { deleteAgentTestCase, startAgentTest } from "@goatcitadel/mission-control-shared/api/agent-tests";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { AreaHeader } from "../../../ui/AreaHeader";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { IconButton } from "../../../ui/IconButton";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { RELATED_PAGES_LIST, RelatedPageRow } from "../../../ui/RelatedPageRow";
import { Section } from "../../../ui/Section";
import { StatusBadge } from "../../../ui/StatusBadge";
import { TimeText } from "../../../ui/TimeText";
import { testRunHref } from "../agents-links";
import { SaveTestDialog } from "./SaveTestDialog";
import { TestRunPage } from "./TestRunPage";
import { TestSetupForm } from "./TestSetupForm";
import { EMPTY_SETUP, fromCase, toRunInput, useTestSetup } from "./test-setup";
import { levelLabel, oneLine } from "./test-words";
import { testCasesQuery, testKeys, testRunsQuery } from "./testing-queries";
import { ActionError } from "./ActionError";
import { useTestAction } from "./use-test-action";

/** The Testing tab: a new test with the earlier ones below it, or one test and its answers. */
export function TestingPage({ runId, workspaceId }: { runId?: string; workspaceId: string }) {
  return runId ? (
    <TestRunPage runId={runId} workspaceId={workspaceId} />
  ) : (
    <Prepare key={workspaceId} workspaceId={workspaceId} />
  );
}

function Prepare({ workspaceId }: { workspaceId: string }) {
  const { navigate } = useCockpitRoute();
  const client = useQueryClient();
  const setup = useTestSetup(workspaceId);
  const start = useTestAction("start");
  const [saving, setSaving] = useState(false);
  const { assignment, criteria, caseId } = setup.value;
  const canSave = Boolean(assignment.trim()) && !caseId && criteria.every(({ label }) => label.trim());
  return (
    <>
      <AreaHeader
        title="Testing"
        description="Give agents the same assignment and compare what comes back. Tests use the same runtime as Chat, kept apart from your real work."
        actions={
          <>
            <Button variant="ghost" disabled={!setup.isDirty} onClick={setup.discard}>
              Start over
            </Button>
            <Button disabled={!canSave} onClick={() => setSaving(true)}>
              Save for later
            </Button>
          </>
        }
      />
      <TestSetupForm
        setup={setup.value}
        onChange={setup.setValue}
        busy={Boolean(start.busy)}
        error={start.error}
        onRun={(confirmed) =>
          void start.run(
            "start",
            () => startAgentTest(toRunInput(setup.value, workspaceId, confirmed)),
            (run) => {
              client.setQueryData(testKeys.run(run.runId), run);
              void client.invalidateQueries({ queryKey: testKeys.runs(workspaceId) });
              // The agents and limits stay, so the next assignment is quick to try. One typed meanwhile stays too.
              setup.setValue((current) =>
                current.assignment === assignment
                  ? {
                      ...EMPTY_SETUP,
                      criteria: current.criteria,
                      blind: current.blind,
                      candidates: current.candidates,
                    }
                  : current,
              );
              navigate(testRunHref(run.runId));
            },
          )
        }
      />
      <SaveTestDialog
        open={saving}
        onClose={() => setSaving(false)}
        workspaceId={workspaceId}
        assignment={assignment}
        criteria={criteria}
      />
      <SavedTests
        workspaceId={workspaceId}
        onUse={(saved) => {
          setup.setValue(fromCase(saved));
          restoreFocusAfterClose(null, null);
        }}
      />
      <RecentTests workspaceId={workspaceId} />
      <Section title="Related pages">
        <ul className={RELATED_PAGES_LIST}>
          <RelatedPageRow
            href="/library/prompt-packs?shell=cockpit"
            scope="agents-testing"
            name="Prompt packs"
            about="See how well a model answers a set of prompts you choose"
          />
        </ul>
      </Section>
    </>
  );
}

function SavedTests({ workspaceId, onUse }: { workspaceId: string; onUse: (saved: AgentTestCase) => void }) {
  const query = useInfiniteQuery(testCasesQuery(workspaceId));
  const client = useQueryClient();
  const remove = useTestAction("delete-saved");
  const saved = query.data?.pages.flatMap((page) => page.items) ?? [];
  if (!saved.length && !query.isError) return null;
  return (
    <Section title="Saved tests">
      {query.isError ? <LoadFailed error={query.error} onRetry={() => void query.refetch()} /> : null}
      <ActionError error={remove.error} />
      <ul className="divide-y divide-line-subtle border-y border-line-subtle">
        {saved.map((entry) => (
          <li key={entry.caseId} className="flex items-center gap-2 py-2 text-sm">
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-fg wrap-anywhere">{entry.title}</span>
              <span className="block truncate text-fg-muted">{oneLine(entry.assignment)}</span>
            </span>
            <Button size="sm" aria-label={`Use ${entry.title}`} onClick={() => onUse(entry)}>
              Use
            </Button>
            <IconButton
              icon={<X aria-hidden="true" className="size-4" />}
              label={`Delete ${entry.title}`}
              disabled={Boolean(remove.busy)}
              onClick={() =>
                void remove.run(
                  entry.caseId,
                  () => deleteAgentTestCase(entry.caseId),
                  async () => {
                    await client.invalidateQueries({ queryKey: testKeys.cases(workspaceId) });
                    restoreFocusAfterClose(null, null);
                  },
                )
              }
            />
          </li>
        ))}
      </ul>
      {query.hasNextPage ? (
        <Button
          size="sm"
          variant="ghost"
          className="mt-2"
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          Show older saved tests
        </Button>
      ) : null}
    </Section>
  );
}

function RecentTests({ workspaceId }: { workspaceId: string }) {
  const query = useQuery(testRunsQuery(workspaceId));
  const runs = query.data?.items ?? [];
  return (
    <Section title="Recent tests">
      {query.isError ? <LoadFailed error={query.error} onRetry={() => void query.refetch()} /> : null}
      {query.isPending ? <p className="text-sm text-fg-muted">Reading your tests…</p> : null}
      {query.data && !runs.length ? (
        <p className="text-sm text-fg-secondary">No tests yet. They stay here until you delete them.</p>
      ) : null}
      {runs.length ? (
        <ul className="divide-y divide-line-subtle border-y border-line-subtle">
          {runs.map((run) => (
            <RecentTest key={run.runId} run={run} />
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

function RecentTest({ run }: { run: AgentTestRunSummary }) {
  const who = run.namesHidden ? `${plural(run.candidateCount, "agent")}, names hidden` : run.names.join(", ");
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm">
      <span className="min-w-0 flex-1 basis-64">
        <NativeOwnerLink
          href={testRunHref(run.runId)}
          scope={run.runId}
          className="block max-w-full truncate font-medium text-fg hover:underline max-sm:py-3"
        >
          {oneLine(run.assignment)}
        </NativeOwnerLink>
        <span className="block text-fg-muted wrap-anywhere">
          {who} · {levelLabel(run.level)} · <TimeText value={run.createdAt} />
        </span>
      </span>
      <StatusBadge status={statusOf(run)} />
    </li>
  );
}

function statusOf({ status, scored, answeredCount, candidateCount }: AgentTestRunSummary) {
  if (status === "running") return { label: "Running", tone: "running" } as const;
  if (status === "stopped") return { label: "Stopped", tone: "neutral" } as const;
  if (answeredCount < candidateCount)
    return { label: `${answeredCount} of ${candidateCount} answered`, tone: "waiting" } as const;
  return scored ? ({ label: "Scored", tone: "done" } as const) : ({ label: "Not scored", tone: "neutral" } as const);
}

function LoadFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <Callout announce={false} tone="error">
      <span className="flex flex-wrap items-center gap-2">
        {describeApiError(error).summary}
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      </span>
    </Callout>
  );
}
