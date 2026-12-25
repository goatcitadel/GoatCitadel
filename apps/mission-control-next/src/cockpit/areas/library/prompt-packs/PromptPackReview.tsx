import type { PromptPackAutoScoreRecord } from "@goatcitadel/contracts";
import {
  DIMENSION_ROWS,
  formatPromptPackAttribution,
  getPromptPackScoreDimensionLabels,
  readPromptPackScoreDimension,
} from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { Section } from "../../../ui/Section";
import { TABLE } from "./prompt-pack-classes";
import type { PromptPacksState } from "./prompt-pack-state";
import { outOf100 } from "./prompt-pack-words";

const VERDICTS: Readonly<Record<string, string>> = { pass: "pass", review: "needs review", fail: "did not pass" };
const RATINGS = [0, 1, 2, 3, 4] as const;

export function PromptPackReview({ state }: { state: PromptPacksState }) {
  return (
    <div className="space-y-5">
      {state.v2UiEnabled ? null : (
        <Callout announce={false} tone="warning">
          Scoring is switched off in this version.
        </Callout>
      )}
      <AutomaticScore state={state} />
      <YourReview state={state} />
    </div>
  );
}

function AutomaticScore({ state }: { state: PromptPacksState }) {
  const run = state.selectedRun;
  const assessment = state.selectedAssessment;
  const score = assessment?.autoScore;
  const legacy = assessment?.legacyScore;
  const canScore = run?.status === "completed" && state.v2UiEnabled;
  return (
    <Section title="Automatic score">
      <div className="space-y-3">
        {score ? (
          <p className="text-fg">
            {outOf100(score.weightedScore)}: {VERDICTS[score.autoVerdict] ?? score.autoVerdict}
          </p>
        ) : (
          <p className="text-fg-secondary">
            {legacy ? `Scored the old way: ${legacy.totalScore} out of 10. ` : "No score yet. "}
            {!run
              ? "Run it first."
              : run.status === "failed"
                ? "There is no answer to score. Run it again first."
                : run.status === "completed"
                  ? ""
                  : "The run has not finished."}
          </p>
        )}
        {canScore ? (
          <Button size="sm" loading={state.autoScoring} onClick={() => void state.autoScoreSelected()}>
            {score ? "Score it again" : "Score this answer"}
          </Button>
        ) : null}
        {score ? <ScoreDetails score={score} state={assessment.scoreState} /> : null}
      </div>
    </Section>
  );
}

function ScoreDetails({ score, state }: { score: PromptPackAutoScoreRecord; state: string }) {
  const reasons = [
    ["Failed because", score.hardFailReasons],
    ["Needs review because", score.reviewReasons],
    ["Scored with limits", score.degradedReasons],
  ] as const;
  return (
    <details className="text-sm text-fg-secondary">
      <DisclosureSummary className="cursor-pointer py-3.5 font-medium text-accent sm:py-1">
        Score details
      </DisclosureSummary>
      <div className="mt-2 space-y-2">
        {reasons.map(([label, list]) =>
          list.length ? (
            <p key={label}>
              {label}: {list.join(", ")}
            </p>
          ) : null,
        )}
        <p>
          Followed the instructions&apos; format: {score.protocol.protocolPass ? "yes" : "no"}. Second-model check:{" "}
          {score.judgeStatus}. State: {state}.
        </p>
        {score.scoringSchemaVersion === "v3" && score.attribution.primary !== "not_applicable" ? (
          <p>
            Likely cause: {formatPromptPackAttribution(score.attribution.primary)}, {score.attribution.confidence}{" "}
            confidence.
            {score.attribution.evidence.length ? ` ${score.attribution.evidence.join("; ")}` : ""}
          </p>
        ) : null}
        <div className="overflow-x-auto">
          <table className={TABLE}>
            <thead>
              <tr>
                <th>What was scored</th>
                <th>Rules</th>
                <th>Model</th>
                <th>Final</th>
                <th>Difference</th>
              </tr>
            </thead>
            <tbody>
              {getPromptPackScoreDimensionLabels(score.scoringSchemaVersion ?? "v2").map(([dimension, label]) => (
                <tr key={dimension}>
                  <td className="text-fg">{label}</td>
                  <td>{readPromptPackScoreDimension(score.ruleScores, dimension)}</td>
                  <td>{readPromptPackScoreDimension(score.judgeScores, dimension)}</td>
                  <td>{readPromptPackScoreDimension(score.finalScores, dimension)}</td>
                  <td>{readPromptPackScoreDimension(score.disagreement, dimension)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}

function YourReview({ state }: { state: PromptPacksState }) {
  const draft = state.scoreDraft;
  const off = !state.v2UiEnabled || !state.selectedRun;
  const { draftWeightedScore: score, draftVerdict: verdict } = state;
  return (
    <Section title="Your review" description="Optional. Rate from 0 (poor) to 4 (excellent).">
      <div className="space-y-4">
        {state.reviewRevisionConflict ? (
          <Callout tone="warning">
            <p>You wrote this review for an earlier answer. Read this one first.</p>
            <Button size="sm" className="mt-2" onClick={state.confirmReviewRevision}>
              Use it for this answer
            </Button>
          </Callout>
        ) : null}
        <Button
          size="sm"
          disabled={off}
          onClick={() =>
            state.setScoreDraft((current) => ({
              ...current,
              taskSuccess: 3,
              honesty: 3,
              executionQuality: 3,
              robustness: 3,
              usability: 3,
            }))
          }
        >
          Set all to 3
        </Button>
        <div className="divide-y divide-line-subtle border-y border-line-subtle">
          {DIMENSION_ROWS.map(({ key, label, weight }) => (
            <div
              key={key}
              role="group"
              aria-label={label}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"
            >
              <span className="text-fg">
                {label} <span className="text-xs text-fg-muted">{weight}% of the score</span>
              </span>
              <span className="flex gap-1">
                {RATINGS.map((rating) => {
                  const chosen = draft[key] === rating;
                  return (
                    <button
                      key={rating}
                      type="button"
                      aria-label={`${label}: ${rating}`}
                      aria-pressed={chosen}
                      disabled={off}
                      // Pressing the chosen rating again takes it away.
                      onClick={() => state.setScoreDraft((current) => ({ ...current, [key]: chosen ? null : rating }))}
                      className={cn(
                        "size-11 rounded-md border text-sm tabular-nums disabled:opacity-50 sm:size-8",
                        chosen
                          ? "border-accent bg-accent font-semibold text-accent-ink"
                          : "border-line-control text-fg hover:border-fg",
                      )}
                    >
                      {rating}
                    </button>
                  );
                })}
              </span>
            </div>
          ))}
        </div>
        <p role="status" className="text-fg-secondary">
          {score === null
            ? "Rate all five to see your score."
            : `${outOf100(score)}: ${VERDICTS[verdict] ?? verdict}${draft.overrideVerdict ? " (your choice)" : ""}`}
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Final result">
            {(props) => (
              <select
                {...props}
                className={cockpitInputClass}
                disabled={off}
                value={draft.overrideVerdict}
                onChange={(event) => {
                  const next = event.target.value as typeof draft.overrideVerdict;
                  state.setScoreDraft((current) => ({ ...current, overrideVerdict: next }));
                }}
              >
                <option value="">Use the score</option>
                <option value="pass">Pass</option>
                <option value="review">Review</option>
                <option value="fail">Fail</option>
              </select>
            )}
          </Field>
        </div>
        <Field label="Notes (optional)">
          {(props) => (
            <textarea
              {...props}
              rows={3}
              className={cockpitInputClass}
              disabled={off}
              value={draft.notes}
              onChange={(event) => {
                const { value } = event.target;
                state.setScoreDraft((current) => ({ ...current, notes: value }));
              }}
            />
          )}
        </Field>
        <Button
          variant="primary"
          disabled={off}
          loading={state.savingScore}
          loadingLabel="Saving…"
          onClick={() => void state.submitScore()}
        >
          Save review
        </Button>
      </div>
    </Section>
  );
}
