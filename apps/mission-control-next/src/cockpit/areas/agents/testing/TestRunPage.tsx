import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw } from "lucide-react";
import type { AgentTestReview, AgentTestRun } from "@goatcitadel/contracts";
import {
  deleteAgentTest,
  reviewAgentTest,
  startAgentTest,
  stopAgentTest,
} from "@goatcitadel/mission-control-shared/api/agent-tests";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useSessionDraft } from "../../../../features/native-routes/library/session-drafts";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { AreaHeader } from "../../../ui/AreaHeader";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { EmptyState } from "../../../ui/EmptyState";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { HeaderAction } from "../../../ui/HeaderAction";
import { TimeText } from "../../../ui/TimeText";
import { testRunHref, TESTING_HREF } from "../agents-links";
import { DeleteTest } from "./DeleteTest";
import { SaveTestDialog } from "./SaveTestDialog";
import { TestAnswer, type Scores } from "./TestAnswer";
import { TestOpinion } from "./TestOpinion";
import { setupFromRun, toRunInput, useTestSetup } from "./test-setup";
import { describeTotal, isActive, levelLabel } from "./test-words";
import { testKeys, testRunQuery } from "./testing-queries";
import { ActionError } from "./ActionError";
import { useTestAction } from "./use-test-action";

export function TestRunPage({ runId, workspaceId }: { runId: string; workspaceId: string }) {
  const { navigate } = useCockpitRoute();
  const query = useQuery(testRunQuery(runId));
  if (query.data)
    return (
      <OpenRun key={runId} run={query.data} workspaceId={workspaceId} stale={query.isError ? query.error : undefined} />
    );
  return (
    <>
      <AreaHeader title="Test" />
      {query.isError ? (
        <EmptyState
          tone="error"
          title="This test couldn't be opened"
          description={describeApiError(query.error).summary}
          action={
            <span className="flex flex-wrap justify-center gap-2">
              <Button onClick={() => void query.refetch()}>Try again</Button>
              <Button onClick={() => navigate(TESTING_HREF)}>Back to Testing</Button>
            </span>
          }
        />
      ) : (
        <p className="text-sm text-fg-muted">Opening the test…</p>
      )}
    </>
  );
}

type AllScores = Readonly<Record<string, Scores>>;

const savedScores = (review: AgentTestReview | undefined): AllScores =>
  Object.fromEntries((review?.scores ?? []).map(({ resultId, scores }) => [resultId, scores]));

function OpenRun({ run, workspaceId, stale }: { run: AgentTestRun; workspaceId: string; stale?: unknown }) {
  const { navigate } = useCockpitRoute();
  const client = useQueryClient();
  const setup = useTestSetup(workspaceId);
  const action = useTestAction(run.runId);
  const [saving, setSaving] = useState(false);
  const { results, criteria, namesHidden } = run;
  const running = run.status === "running";
  const mine = run.reviews.filter(({ kind, scores }) => kind === "person" && scores.length).at(-1);
  const draft = useSessionDraft<AllScores>(
    JSON.stringify(["cockpit-agent-test-scores", run.runId]),
    savedScores(mine),
    mine?.reviewId,
    { label: "Scores for a test", active: false },
  );
  const answered = results.filter(({ answer }) => answer);
  const scored = Object.entries(draft.value).filter(([, scores]) => Object.keys(scores).length);

  const show = (next: AgentTestRun) => {
    client.setQueryData(testKeys.run(run.runId), next);
    void client.invalidateQueries({ queryKey: testKeys.runs(workspaceId) });
  };
  const review = (name: string, scores: AllScores) =>
    action.run(
      name,
      () =>
        reviewAgentTest(run.runId, {
          scores: Object.entries(scores)
            .filter(([, entry]) => Object.keys(entry).length)
            .map(([resultId, entry]) => ({ resultId, scores: entry })),
        }),
      (next) => {
        if (Object.keys(scores).length)
          draft.acceptSaved(scores, next.reviews.filter(({ kind }) => kind === "person").at(-1)?.reviewId, scores);
        show(next);
        // The button that was pressed is gone once the names are there.
        if (namesHidden) restoreFocusAfterClose(null, null);
      },
    );
  const again = setupFromRun(run);
  const prepareAgain = () => {
    setup.setValue(again.setup);
    navigate(TESTING_HREF);
  };
  // Real tools are confirmed for every run, and a draft has to come from its editor again, so both go through the form.
  const needsForm = run.level === "real_tools" || again.missing.length > 0;
  const runAgain = () =>
    needsForm
      ? prepareAgain()
      : void action.run(
          "again",
          () => startAgentTest(toRunInput(again.setup, workspaceId, false)),
          (next) => {
            client.setQueryData(testKeys.run(next.runId), next);
            void client.invalidateQueries({ queryKey: testKeys.runs(workspaceId) });
            navigate(testRunHref(next.runId));
          },
        );
  return (
    <>
      <AreaHeader
        title="Test results"
        description={<Progress run={run} />}
        actions={
          <>
            {running ? (
              <Button
                loading={action.busy === "stop"}
                loadingLabel="Stopping…"
                onClick={() =>
                  void action.run(
                    "stop",
                    () => stopAgentTest(run.runId),
                    (next) => {
                      show(next);
                      restoreFocusAfterClose(null, null);
                    },
                  )
                }
              >
                Stop test
              </Button>
            ) : namesHidden ? null : (
              <HeaderAction
                icon={RefreshCw}
                label={needsForm ? "Set up again" : "Run again"}
                loading={action.busy === "again"}
                onClick={runAgain}
              />
            )}
            <HeaderAction icon={Plus} label="New test" onClick={() => navigate(TESTING_HREF)} />
          </>
        }
      />
      <Announcement run={run} />
      {stale ? (
        <Callout announce={false} tone="error">
          {describeApiError(stale).summary} What you see here may be out of date.
        </Callout>
      ) : null}
      <ActionError error={action.error} />
      <details open={run.assignment.length < 400} className="text-sm">
        <DisclosureSummary className="w-fit cursor-pointer py-3 font-medium text-fg sm:py-1">
          Assignment
        </DisclosureSummary>
        <p className="mt-1 whitespace-pre-wrap text-base text-fg-secondary wrap-anywhere">{run.assignment}</p>
        {run.assignment && !run.caseId ? (
          <Button size="sm" variant="ghost" className="mt-2" onClick={() => setSaving(true)}>
            Save this test for later
          </Button>
        ) : null}
      </details>
      <SaveTestDialog
        open={saving}
        onClose={() => setSaving(false)}
        workspaceId={workspaceId}
        assignment={run.assignment}
        criteria={criteria}
      />
      {namesHidden && !running ? (
        <Callout announce={false}>
          Names are hidden, and the answers are in a random order. An answer can still give away who wrote it.
        </Callout>
      ) : null}
      <div
        className={
          results.length > 1 ? "grid grid-cols-1 gap-3 md:grid-cols-2 [&:has(>:nth-child(3))]:2xl:grid-cols-3" : "grid"
        }
      >
        {results.map((result) => (
          <TestAnswer
            key={result.resultId}
            result={result}
            level={run.level}
            workspaceId={run.workspaceId}
            criteria={criteria}
            scores={draft.value[result.resultId] ?? {}}
            onScore={
              running
                ? undefined
                : (criterionId, score) =>
                    draft.setValue((current) => ({
                      ...current,
                      [result.resultId]: withScore(current[result.resultId] ?? {}, criterionId, score),
                    }))
            }
            onChanged={() => void client.invalidateQueries({ queryKey: testKeys.run(run.runId) })}
          />
        ))}
      </div>
      {running ? null : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p className="min-w-0 flex-1 basis-64 text-sm text-fg-muted">
            {answered.length
              ? "Scores are your judgement of these answers, not proof that they're correct."
              : "No agent answered, so there is nothing to score."}
          </p>
          {namesHidden ? (
            <Button loading={action.busy === "names"} loadingLabel="Showing…" onClick={() => void review("names", {})}>
              Show names without scoring
            </Button>
          ) : null}
          {answered.length ? (
            <Button
              variant="primary"
              disabled={!scored.length || (Boolean(mine) && !draft.isDirty)}
              loading={action.busy === "score"}
              loadingLabel="Saving…"
              onClick={() => void review("score", draft.value)}
            >
              {namesHidden ? "Save scores and show names" : "Save scores"}
            </Button>
          ) : null}
        </div>
      )}
      {running || namesHidden || !answered.length ? null : <TestOpinion run={run} onChanged={show} />}
      {running ? null : (
        <DeleteTest
          deleting={action.busy === "delete"}
          onDelete={() =>
            void action.run(
              "delete",
              () => deleteAgentTest(run.runId),
              () => {
                draft.discard();
                void client.invalidateQueries({ queryKey: testKeys.runs(workspaceId) });
                navigate(TESTING_HREF);
                client.removeQueries({ queryKey: testKeys.run(run.runId) });
              },
            )
          }
        />
      )}
    </>
  );
}

const withScore = (scores: Scores, criterionId: string, score: number | undefined): Scores =>
  Object.fromEntries(
    Object.entries({ ...scores, [criterionId]: score }).filter(
      (entry): entry is [string, number] => entry[1] !== undefined,
    ),
  );

function Progress({ run }: { run: AgentTestRun }) {
  const { results, finishedAt, status } = run;
  const answered = results.filter(({ answer }) => answer).length;
  const total = status === "running" ? undefined : describeTotal(run);
  return (
    <>
      {levelLabel(run.level)} ·{" "}
      {status === "running" ? (
        `${results.filter((result) => !isActive(result)).length} of ${results.length} done`
      ) : (
        <>
          <TimeText value={finishedAt ?? run.createdAt} prefix={status === "stopped" ? "stopped" : "finished"} /> ·{" "}
          {answered} of {results.length} answered
        </>
      )}
      {total ? ` · ${total}` : null}
    </>
  );
}

/** Answers come in by themselves, so someone who can't see the page change is told when it needs them or ends. */
function Announcement({ run }: { run: AgentTestRun }) {
  const waiting = run.results.filter(({ status }) => status === "needs_approval").length;
  const [watched, setWatched] = useState(false);
  useEffect(() => {
    if (run.status === "running") setWatched(true);
  }, [run.status]);
  return (
    <p role="status" className="sr-only">
      {waiting
        ? `${plural(waiting, "agent needs", "agents need")} your approval.`
        : watched && run.status !== "running"
          ? "The test has ended."
          : ""}
    </p>
  );
}
