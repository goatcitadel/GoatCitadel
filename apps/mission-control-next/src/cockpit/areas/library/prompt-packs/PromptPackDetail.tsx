import type { TestResultFilter } from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";
import { FILTER_OPTIONS } from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { cockpitInputClass } from "../../../ui/input-class";
import { LibraryKnowledgeFold as Fold } from "../LibraryKnowledgeFold";
import { PromptPackClear, PromptPackCompare } from "./PromptPackCompare";
import { PromptPackLink, type PromptPackGo } from "./PromptPackLink";
import { PromptPackResults } from "./PromptPackResults";
import { PromptPackRunSettings } from "./PromptPackRunSettings";
import { PromptPackTuning } from "./PromptPackTuning";
import { modelName, type PromptPacksState } from "./prompt-pack-state";
import { describeResult, RESULT_ORDER, RESULT_WORDS, summarizeResults } from "./prompt-pack-words";

/** One pack: how it did, its prompts, then the less-used tools folded below them. */
export function PromptPackDetail({
  state,
  workspaceId,
  packId,
  go,
  cameFrom,
}: {
  state: PromptPacksState;
  workspaceId: string;
  packId: string;
  go: PromptPackGo;
  /** The comparison just left for this page, which opens where it is listed. */
  cameFrom?: string;
}) {
  const { headline, rest } = summarizeResults(state.testOutcomeSummary, state.tests.length);
  const model = state.selectedRunModel;
  const using = model?.providerId ? modelName(state, model.providerId, model.model) : null;
  const run = state.benchmarkActive && state.benchmarkStatus?.run.packId === packId ? state.benchmarkStatus : null;
  const progress = run
    ? `Running. ${run.progress.completedItems} of ${run.progress.totalItems} done. You can leave this page.`
    : null;
  return (
    <>
      <section className="space-y-1">
        <h2 className="font-display text-lg font-semibold text-fg">{headline}</h2>
        {rest ? <p className="text-fg-secondary">{rest}</p> : null}
        {progress ? <p className="text-fg-secondary">{progress}</p> : null}
        <p className="text-xs text-fg-muted">
          {using
            ? `Runs use ${using}. Change it in Run settings.`
            : "Choose a model in Run settings before you run it."}
        </p>
      </section>
      <PromptRows state={state} packId={packId} go={go} />
      <div className="border-b border-line-subtle">
        <Fold
          title="Run settings"
          description={`${using ?? "No model chosen"} · ${state.autoScoreOnRun ? "Scores each answer after it runs" : "Leaves answers unscored"}`}
        >
          <PromptPackRunSettings state={state} />
        </Fold>
        <Fold title="Results over time" description="Average score, trends, and the latest comparison">
          <PromptPackResults state={state} packId={packId} />
        </Fold>
        <Fold
          title="Compare models"
          description="Run chosen prompts on several models, or repeat old runs"
          linked={cameFrom}
        >
          <PromptPackCompare state={state} workspaceId={workspaceId} packId={packId} go={go} />
        </Fold>
        {state.retuneEnabled ? (
          <Fold title="Prompt tuning" description="Measure whether a changed prompt really does better">
            <PromptPackTuning state={state} />
          </Fold>
        ) : null}
        <Fold title="Clear results" description="Remove saved runs or scores for this pack">
          <PromptPackClear state={state} />
        </Fold>
      </div>
    </>
  );
}

function PromptRows({ state, packId, go }: { state: PromptPacksState; packId: string; go: PromptPackGo }) {
  const total = state.tests.length;
  const count = (value: TestResultFilter) =>
    FILTER_OPTIONS.find((option) => option.value === value)?.count(state.testOutcomeSummary, total) ?? 0;
  return (
    <section aria-label="Prompts">
      <div className="flex items-center gap-3 border-b border-line-subtle pb-2">
        <h2 className="flex-1 text-base font-semibold text-fg">Prompts</h2>
        <select
          aria-label="Show"
          className={cn(cockpitInputClass, "w-auto max-w-60")}
          value={state.testResultFilter}
          onChange={(event) => state.setTestResultFilter(event.target.value as TestResultFilter)}
        >
          <option value="all">All {total}</option>
          {RESULT_ORDER.map((value) => (
            <option key={value} value={value}>
              {RESULT_WORDS[value].label} ({count(value)})
            </option>
          ))}
        </select>
      </div>
      <ul className="divide-y divide-line-subtle border-b border-line-subtle">
        {state.filteredTests.map((test) => {
          const active = state.activeRun?.testId === test.testId;
          const result = active
            ? { label: "Running…", dot: "bg-status-running" }
            : describeResult(state.latestRunByTest.get(test.testId), state.latestAssessmentByTest.get(test.testId));
          return (
            <li key={test.testId} className="flex items-center gap-3">
              <PromptPackLink
                place={{ packId, testId: test.testId }}
                go={go}
                className="group flex min-h-15 min-w-0 flex-1 flex-col justify-center gap-0.5 py-1.5 text-fg sm:min-h-12 sm:flex-row sm:items-center sm:justify-start sm:gap-4"
              >
                <span className="min-w-0 break-words font-semibold group-hover:underline sm:flex-1">{test.title}</span>
                <span className="flex items-center gap-2 text-xs text-fg-secondary sm:w-60 sm:shrink-0">
                  <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", result.dot)} />
                  <span>
                    {result.label}
                    {state.hasReviewDraft(test.testId) ? " · Unsaved review" : ""}
                  </span>
                </span>
              </PromptPackLink>
              <Button
                size="sm"
                aria-label={`Run ${test.title}`}
                loading={active}
                disabled={state.running && !active}
                onClick={() => void state.runOne(test, "single")}
              >
                Run
              </Button>
            </li>
          );
        })}
      </ul>
      {total > 0 && !state.filteredTests.length ? (
        <p className="py-4 text-fg-secondary">No prompts match. Choose All to see every prompt.</p>
      ) : null}
    </section>
  );
}
