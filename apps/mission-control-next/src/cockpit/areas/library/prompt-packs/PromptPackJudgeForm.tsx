import { useId, useRef, useState, type Ref } from "react";
import type {
  ModelComparisonCandidate,
  ModelComparisonJudgeRequest,
  ModelComparisonJudgment,
  ModelComparisonRun,
  PromptPackTestRecord,
} from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { judgeModelComparison } from "@goatcitadel/mission-control-shared/api/model-comparisons";
import {
  discardSessionDraft,
  hasSessionDraft,
  useSessionDraft,
} from "../../../../features/native-routes/library/session-drafts";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { PAPER, TOUCH_LABEL } from "./prompt-pack-classes";
import { answersTo, latestJudgments } from "./prompt-pack-comparison";

type Rating = ModelComparisonJudgment["scores"][number]["quality"];
const RATINGS = [0, 1, 2, 3, 4] as const satisfies readonly Rating[];
const EQUAL = "equal";
const LONGEST_NOTE = 4_000;

interface Draft {
  /** The better answer's candidate, `EQUAL`, or nothing yet. */
  choice: string;
  ratings: Readonly<Record<string, Rating>>;
  notes: string;
}

/** Drafts of judgments share this start, so leaving their page can ask about them. */
export const JUDGMENT_DRAFT = "prompt-pack-judgment:";
const draftKey = (comparisonId: string, testId: string) => `${JUDGMENT_DRAFT}${comparisonId}:${testId}`;
export const hasJudgmentDraft = (run: ModelComparisonRun, testIds = run.testIds) =>
  testIds.some((testId) => hasSessionDraft(draftKey(run.comparisonId, testId)));
export const discardJudgmentDrafts = (run: ModelComparisonRun) =>
  run.testIds.forEach((testId) => discardSessionDraft(draftKey(run.comparisonId, testId)));

const savedDraft = (judgment?: ModelComparisonJudgment): Draft => ({
  choice: judgment ? (judgment.winnerCandidateId ?? EQUAL) : "",
  ratings: Object.fromEntries((judgment?.scores ?? []).map((score) => [score.candidateId, score.quality])),
  notes: judgment?.notes ?? "",
});

/** The answers to one prompt side by side, under letters, and which of them the operator finds better. */
export function PromptPackJudgeForm({
  run,
  testId,
  test,
  named,
  nameOf,
  onMove,
  previous,
  next,
  saveLabel,
  onSaved,
  onCancel,
  sectionRef,
}: {
  run: ModelComparisonRun;
  testId: string;
  /** Missing when the pack no longer has this prompt. */
  test?: PromptPackTestRecord;
  /** Whether the models' names are shown beside the letters. */
  named: boolean;
  nameOf: (candidate: ModelComparisonCandidate) => string;
  onMove: (testId: string) => void;
  previous?: string;
  next?: string;
  saveLabel: string;
  /** `done` is false when more was written while it was being saved, so the prompt stays open. */
  onSaved: (judgment: ModelComparisonJudgment, done: boolean) => Promise<void>;
  /** Goes back without the change. Only there when what is saved can stay as it is. */
  onCancel?: () => void;
  sectionRef: Ref<HTMLElement>;
}) {
  const group = useId();
  const answers = answersTo(run, testId);
  const saved = latestJudgments(run).get(testId);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const busy = useRef(false);
  const draft = useSessionDraft<Draft>(draftKey(run.comparisonId, testId), savedDraft(saved), saved?.judgmentId, {
    label: "your choice for this prompt",
    onSave: async () => {
      if (!draft.value.choice) throw new Error("Choose the better answer first.");
      return save();
    },
  });
  const { choice, ratings, notes } = draft.value;

  async function save(): Promise<boolean> {
    if (busy.current) return false;
    const written = draft.value;
    busy.current = true;
    setSaving(true);
    setProblem(undefined);
    try {
      const judgment = await judgeModelComparison(run.comparisonId, toRequest(run, testId, written));
      const done = draft.acceptSaved(written, judgment.judgmentId, written);
      await onSaved(judgment, done);
      return done;
    } catch (error) {
      setProblem(describeApiError(error).summary);
      return false;
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const rate = (candidateId: string, rating?: Rating) =>
    draft.setValue((current) => ({
      ...current,
      ratings: Object.fromEntries(
        run.candidates.flatMap((candidate) => {
          const kept = candidate.candidateId === candidateId ? rating : current.ratings[candidate.candidateId];
          return kept === undefined ? [] : [[candidate.candidateId, kept]];
        }),
      ),
    }));

  const place = `Prompt ${run.testIds.indexOf(testId) + 1} of ${run.testIds.length}`;
  const title = `${place}: ${test?.title ?? "No longer in this pack"}`;
  const better = answers.length > 2 ? "This one is best" : "This one is better";
  const missing = run.candidates.filter((candidate) => !answers.some((answer) => answer.candidate === candidate));
  return (
    <section ref={sectionRef} aria-label={title} tabIndex={-1} className="space-y-4 outline-none">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 break-words font-display text-lg font-semibold text-fg">{title}</h2>
        {previous || next ? (
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" disabled={!previous} onClick={() => previous && onMove(previous)}>
              Previous
            </Button>
            <Button size="sm" variant="ghost" disabled={!next} onClick={() => next && onMove(next)}>
              Next
            </Button>
          </div>
        ) : null}
      </div>
      {test ? (
        <details className="text-sm text-fg-secondary">
          <DisclosureSummary className="w-fit cursor-pointer py-3.5 font-medium text-accent sm:py-1">
            The prompt
          </DisclosureSummary>
          <pre className={cn(PAPER, "mt-2")}>{test.prompt}</pre>
        </details>
      ) : null}
      <fieldset className="min-w-0 space-y-3">
        <legend className="sr-only">{title}</legend>
        <div className="grid grid-cols-1 gap-x-6 border-b border-line-subtle sm:grid-cols-2">
          {answers.map(({ candidate, result }) => {
            const answer = `Answer ${candidate.blindLabel}`;
            return (
              <div key={candidate.candidateId} className="flex min-w-0 flex-col gap-3 border-t border-line-subtle py-4">
                <h3 className="break-words font-semibold text-fg">
                  {answer}
                  {named ? `: ${nameOf(candidate)}` : ""}
                </h3>
                <pre aria-label={answer} className={PAPER}>
                  {result.responseText}
                </pre>
                <div className="mt-auto space-y-1">
                  <label className={cn(TOUCH_LABEL, "font-medium")}>
                    <input
                      type="radio"
                      name={group}
                      className="size-4 shrink-0 accent-accent"
                      aria-label={`${better}: ${answer}`}
                      checked={choice === candidate.candidateId}
                      onChange={() => draft.setValue((current) => ({ ...current, choice: candidate.candidateId }))}
                    />
                    {better}
                  </label>
                  <QualityRating
                    label={`Quality of ${answer}`}
                    value={ratings[candidate.candidateId]}
                    onChange={(rating) => rate(candidate.candidateId, rating)}
                  />
                </div>
              </div>
            );
          })}
        </div>
        {missing.length ? (
          <p className="text-sm text-fg-secondary">
            Missing for this prompt: {missing.map((candidate) => `Answer ${candidate.blindLabel}`).join(", ")}.
          </p>
        ) : null}
        <label className={cn(TOUCH_LABEL, "font-medium")}>
          <input
            type="radio"
            name={group}
            className="size-4 shrink-0 accent-accent"
            checked={choice === EQUAL}
            onChange={() => draft.setValue((current) => ({ ...current, choice: EQUAL }))}
          />
          They are equally good
        </label>
        <p className="text-xs text-fg-muted">Quality is optional. 0 is poor, 4 is excellent.</p>
      </fieldset>
      <Field label="Notes (optional)">
        {(props) => (
          <textarea
            {...props}
            rows={3}
            maxLength={LONGEST_NOTE}
            className={cockpitInputClass}
            value={notes}
            onChange={(event) => {
              const { value } = event.target;
              draft.setValue((current) => ({ ...current, notes: value }));
            }}
          />
        )}
      </Field>
      {problem ? <Callout tone="error">{problem}</Callout> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={!choice}
          loading={saving}
          loadingLabel="Saving…"
          onClick={() => void save()}
        >
          {saveLabel}
        </Button>
        {onCancel ? (
          <Button
            disabled={saving}
            onClick={() => {
              draft.discard();
              onCancel();
            }}
          >
            Cancel
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function toRequest(run: ModelComparisonRun, testId: string, draft: Draft): ModelComparisonJudgeRequest {
  const notes = draft.notes.trim();
  return {
    testId,
    ...(draft.choice === EQUAL ? {} : { winnerCandidateId: draft.choice }),
    scores: run.candidates.flatMap(({ candidateId }) => {
      const quality = draft.ratings[candidateId];
      return quality === undefined ? [] : [{ candidateId, quality }];
    }),
    ...(notes ? { notes } : {}),
  };
}

function QualityRating({
  label,
  value,
  onChange,
}: {
  label: string;
  value?: Rating;
  onChange: (rating?: Rating) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="text-sm text-fg-secondary">Quality</span>
      <span className="flex gap-1">
        {RATINGS.map((rating) => {
          const chosen = value === rating;
          return (
            <button
              key={rating}
              type="button"
              aria-label={`${label}: ${rating}`}
              aria-pressed={chosen}
              // Pressing the chosen rating again takes it away.
              onClick={() => onChange(chosen ? undefined : rating)}
              className={cn(
                "size-11 rounded-md border text-sm tabular-nums sm:size-8",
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
  );
}
