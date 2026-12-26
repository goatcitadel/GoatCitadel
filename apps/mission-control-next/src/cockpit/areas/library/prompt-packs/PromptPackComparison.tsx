import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Eye, EyeOff } from "lucide-react";
import type { ModelComparisonCandidate, ModelComparisonRun } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  cancelModelComparison,
  deleteModelComparison,
  runModelComparison,
} from "@goatcitadel/mission-control-shared/api/model-comparisons";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { presentErrorText } from "../../../lib/present-error";
import { AreaHeader } from "../../../ui/AreaHeader";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { EmptyState } from "../../../ui/EmptyState";
import { restoreFocus, restoreFocusAfterClose } from "../../../ui/focus-return";
import { HeaderAction } from "../../../ui/HeaderAction";
import { PROGRESS_BAR_CLASS } from "../../../ui/progress-bar";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { PromptPackComparisonResult } from "./PromptPackComparisonResult";
import { discardJudgmentDrafts, PromptPackJudgeForm } from "./PromptPackJudgeForm";
import { PromptPackLink, type PromptPackGo } from "./PromptPackLink";
import {
  answersIn,
  answersTo,
  isAnswered,
  judgingOf,
  latestJudgments,
  scoreComparison,
} from "./prompt-pack-comparison";
import { modelName, type PromptPacksState } from "./prompt-pack-state";
import { useComparison } from "./use-prompt-pack-comparisons";

interface PageProps {
  state: PromptPacksState;
  packId: string;
  go: PromptPackGo;
  /** The page itself, whose top a new prompt starts at. */
  page: RefObject<HTMLElement | null>;
  /** What other work on this pack has to say, under the title. */
  messages: ReactNode;
}

/** One comparison: getting its answers, judging them under letters, then the result with the models' names. */
export function PromptPackComparison({
  workspaceId,
  comparisonId,
  ...props
}: PageProps & { workspaceId: string; comparisonId: string }) {
  const comparison = useComparison(workspaceId, props.packId, comparisonId);
  if (comparison.run) return <OpenComparison {...props} comparison={comparison} run={comparison.run} />;
  return (
    <>
      <AreaHeader title="Comparison" />
      {props.messages}
      {comparison.gone ? (
        <EmptyState
          title="This comparison is not here"
          description="It may have been deleted, or it may belong to another pack."
          action={
            <PromptPackLink place={{ packId: props.packId }} go={props.go}>
              See this pack
            </PromptPackLink>
          }
        />
      ) : comparison.error ? (
        <>
          <Callout tone="error">{describeApiError(comparison.error).summary}</Callout>
          <Button className="self-start" loading={comparison.reading} onClick={() => void comparison.read()}>
            Try again
          </Button>
        </>
      ) : (
        <p aria-busy="true" className="text-sm text-fg-muted">
          Loading the comparison…
        </p>
      )}
    </>
  );
}

/** Which prompt is open. `until` is the judgment that ends it, and `asked` says the operator moved there. */
interface Open {
  testId?: string;
  until?: string;
  asked?: boolean;
}

function OpenComparison({
  state,
  packId,
  go,
  page,
  messages,
  comparison,
  run,
}: PageProps & { comparison: ReturnType<typeof useComparison>; run: ModelComparisonRun }) {
  const { show, current } = comparison;
  const [open, setOpen] = useState<Open>({});
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState<"run" | "stop" | "delete" | "check">();
  const [problem, setProblem] = useState<string>();
  const section = useRef<HTMLElement>(null);
  const { ready, next, finished } = judgingOf(run);

  // The prompt on the page stays there, whatever else is judged or comes in, until the operator moves on.
  const over = Boolean(open.until) && run.judgments.some((judgment) => judgment.judgmentId === open.until);
  const here = open.testId && ready.includes(open.testId) && !over ? open.testId : next;
  if (over || here !== open.testId) setOpen({ testId: here, asked: over });
  const move = (testId: string) => setOpen({ testId, asked: true });
  useEffect(() => {
    if (!open.asked) return;
    page.current?.scrollIntoView?.({ block: "start" });
    if (section.current) section.current.focus({ preventScroll: true });
    else restoreFocus(null, null);
  }, [open, page]);

  const nameOf = (candidate: ModelComparisonCandidate) => modelName(state, candidate.providerId, candidate.model);
  const testOf = (testId: string) => state.tests.find((test) => test.testId === testId);
  const titleOf = (testId: string) => testOf(testId)?.title ?? "A prompt no longer in this pack";

  const view =
    run.status === "queued" ? "new" : here ? "judge" : finished ? "result" : run.status === "running" ? "wait" : "none";
  const { winner } = scoreComparison(run);
  const title = {
    new: "Not started yet",
    wait: "Getting the answers",
    judge: here && answersTo(run, here).length > 2 ? "Which answer is best?" : "Which answer is better?",
    none: "No answers to compare",
    result: winner ? `${nameOf(winner)} did best` : "It's a draw",
  }[view];
  // Answers come in by themselves, so someone who can't see the page change is told once they can go on.
  const [waited, setWaited] = useState(false);
  if (view === "wait" && !waited) setWaited(true);

  const ask = async (what: "run" | "stop", request: (comparisonId: string) => Promise<ModelComparisonRun>) => {
    setBusy(what);
    setProblem(undefined);
    try {
      const answer = await request(run.comparisonId);
      await show(() => answer);
      // The button that was pressed goes away with what it changed.
      if (current()) restoreFocusAfterClose(null, null);
    } catch (error) {
      if (current()) setProblem(describeApiError(error).summary);
    } finally {
      if (current()) setBusy(undefined);
    }
  };
  const start = () => void ask("run", runModelComparison);
  // What is on the page stays there when reading it again fails, so the page has to say that it may be old.
  const stale = comparison.error
    ? `${describeApiError(comparison.error).summary} What you see here may be out of date.`
    : undefined;
  const check = async () => {
    setBusy("check");
    await comparison.read();
    if (current()) setBusy(undefined);
  };
  const remove = async () => {
    setBusy("delete");
    setProblem(undefined);
    try {
      await deleteModelComparison(run.comparisonId);
      discardJudgmentDrafts(run);
      comparison.forget();
      if (current()) go({ packId });
    } catch (error) {
      if (!current()) return;
      setProblem(describeApiError(error).summary);
      setBusy(undefined);
    }
  };

  const judgments = latestJudgments(run);
  const position = here ? ready.indexOf(here) : -1;
  const moreToJudge = run.status === "running" || ready.some((testId) => testId !== here && !judgments.has(testId));
  return (
    <>
      <AreaHeader
        title={title}
        actions={
          view === "judge" ? (
            <HeaderAction
              icon={named ? EyeOff : Eye}
              label={named ? "Hide the names" : "See the names now"}
              onClick={() => setNamed(!named)}
            />
          ) : null
        }
      />
      <p role="status" className="sr-only">
        {waited && view !== "wait" ? title : ""}
      </p>
      {messages}
      {problem || stale ? <Callout tone="error">{[problem, stale].filter(Boolean).join(" ")}</Callout> : null}
      {stale ? (
        <Button className="self-start" loading={busy === "check"} loadingLabel="Checking…" onClick={() => void check()}>
          Check again
        </Button>
      ) : null}
      {view === "new" ? (
        <div className="space-y-3">
          <p className="text-fg-secondary">
            {plural(run.testIds.length, "prompt")}, {plural(run.candidates.length, "model")}. Each prompt runs once per
            model.
          </p>
          <Button variant="primary" loading={busy === "run"} loadingLabel="Starting…" onClick={start}>
            Start
          </Button>
        </div>
      ) : run.status === "running" ? (
        <Progress run={run} stopping={busy === "stop"} onStop={() => void ask("stop", cancelModelComparison)} />
      ) : (
        <MissingAnswers
          run={run}
          nameOf={named || view !== "judge" ? nameOf : undefined}
          asking={busy === "run"}
          onAsk={start}
        />
      )}
      {view === "judge" && here ? (
        <PromptPackJudgeForm
          key={here}
          sectionRef={section}
          run={run}
          testId={here}
          test={testOf(here)}
          named={named}
          nameOf={nameOf}
          onMove={move}
          previous={finished ? undefined : ready[position - 1]}
          next={finished ? undefined : ready[position + 1]}
          saveLabel={
            judgments.has(here) ? "Save" : moreToJudge ? "Save and show the next prompt" : "Save and see the result"
          }
          onSaved={(judgment, done) => {
            if (done) setOpen((now) => (now.testId === here ? { ...now, until: judgment.judgmentId } : now));
            return show((shown) => ({ ...shown, judgments: [...shown.judgments, judgment] }));
          }}
          onCancel={finished ? () => setOpen({ asked: true }) : undefined}
        />
      ) : null}
      {view === "result" ? (
        <PromptPackComparisonResult
          run={run}
          nameOf={nameOf}
          titleOf={titleOf}
          onChange={(testId) => {
            // The result has just named them, so there is nothing left to hide.
            setNamed(true);
            move(testId);
          }}
        />
      ) : null}
      {run.status === "running" ? null : (
        <DeleteComparison deleting={busy === "delete"} onDelete={() => void remove()} />
      )}
    </>
  );
}

function Progress({ run, stopping, onStop }: { run: ModelComparisonRun; stopping: boolean; onStop: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="text-fg-secondary">{answersIn(run)}. You can leave this page.</p>
        <progress
          aria-label="Answers in"
          className={PROGRESS_BAR_CLASS}
          value={run.results.filter(isAnswered).length}
          max={run.results.length}
        />
      </div>
      <Button loading={stopping} loadingLabel="Stopping…" onClick={onStop}>
        Stop
      </Button>
    </div>
  );
}

/** Which answers never came, and a way to ask for them again. Why is said only where the models may be named. */
function MissingAnswers({
  run,
  nameOf,
  asking,
  onAsk,
}: {
  run: ModelComparisonRun;
  nameOf?: (candidate: ModelComparisonCandidate) => string;
  asking: boolean;
  onAsk: () => void;
}) {
  const missing = run.results.filter((result) => !isAnswered(result));
  if (!missing.length) return null;
  const blocked = run.testIds.length - judgingOf(run).ready.length;
  const one = missing.length === 1;
  return (
    <Callout announce={false} tone="warning">
      <p>
        {plural(missing.length, "answer")} {one ? "is" : "are"} missing
        {blocked ? `, so ${plural(blocked, "prompt")} can't be judged` : ""}.
      </p>
      {nameOf ? (
        <ul className="mt-2 space-y-1">
          {reasonsFor(run, missing).map(({ candidate, prompts, summary, detail }) => (
            <li key={`${candidate.candidateId}:${summary}`}>
              {nameOf(candidate)}, {plural(prompts, "prompt")}: {summary}
              {detail ? (
                <TechnicalDetails>
                  <pre className="mt-2 whitespace-pre-wrap break-words">{detail}</pre>
                </TechnicalDetails>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <Button size="sm" className="mt-2" loading={asking} loadingLabel="Starting…" onClick={onAsk}>
        {one ? "Get it again" : "Get them again"}
      </Button>
    </Callout>
  );
}

/** One line for each model and reason, however many prompts it was. */
function reasonsFor(run: ModelComparisonRun, missing: ModelComparisonRun["results"]) {
  return run.candidates.flatMap((candidate) => {
    const reasons = missing
      .filter((result) => result.candidateId === candidate.candidateId)
      .map((result) =>
        result.error ? presentErrorText(result.error) : { summary: "It stopped before the answer was in." },
      );
    return [...new Set(reasons.map((reason) => reason.summary))].map((summary) => {
      const same = reasons.filter((reason) => reason.summary === summary);
      const detail = same.find((reason) => "detail" in reason && reason.detail);
      return {
        candidate,
        summary,
        prompts: same.length,
        detail: detail && "detail" in detail ? detail.detail : undefined,
      };
    });
  });
}

function DeleteComparison({ deleting, onDelete }: { deleting: boolean; onDelete: () => void }) {
  const [asking, setAsking] = useState(false);
  // Once asked, the button that comes back takes the keyboard position its question had.
  const [asked, setAsked] = useState(false);
  const question = "Delete this comparison and what you chose? You cannot get it back.";
  return (
    <div className="border-t border-line-subtle pt-4">
      {asking ? (
        <div role="group" aria-label={question} className="space-y-2">
          <p>{question}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" loading={deleting} loadingLabel="Deleting…" onClick={onDelete}>
              Yes, delete it
            </Button>
            <Button autoFocus disabled={deleting} onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="danger"
          autoFocus={asked}
          onClick={() => {
            setAsked(true);
            setAsking(true);
          }}
        >
          Delete this comparison
        </Button>
      )}
    </div>
  );
}
