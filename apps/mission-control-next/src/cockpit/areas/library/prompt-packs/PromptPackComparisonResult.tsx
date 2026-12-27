import type { ModelComparisonCandidate, ModelComparisonRun } from "@goatcitadel/contracts";
import { formatDuration, formatMoney } from "@goatcitadel/mission-control-shared/content/format";
import { cn } from "../../../lib/cn";
import { Button } from "../../../ui/Button";
import { Section } from "../../../ui/Section";
import { TABLE } from "./prompt-pack-classes";
import { hasJudgmentDraft } from "./PromptPackJudgeForm";
import { answersTo, judgingOf, latestJudgments, scoreComparison } from "./prompt-pack-comparison";

const UNKNOWN = "Not recorded";

/** How each model did, with their names, then what was chosen for each prompt. */
export function PromptPackComparisonResult({
  run,
  nameOf,
  titleOf,
  onChange,
}: {
  run: ModelComparisonRun;
  nameOf: (candidate: ModelComparisonCandidate) => string;
  titleOf: (testId: string) => string;
  onChange: (testId: string) => void;
}) {
  const { models, judged } = scoreComparison(run);
  const { ready } = judgingOf(run);
  const judgments = latestJudgments(run);
  const chosenFor = (testId: string) => {
    if (!ready.includes(testId)) return "Not judged, because an answer is missing.";
    const winner = run.candidates.find(
      (candidate) => candidate.candidateId === judgments.get(testId)?.winnerCandidateId,
    );
    if (!winner) return "Equally good.";
    return `${nameOf(winner)} was ${answersTo(run, testId).length > 2 ? "best" : "better"}.`;
  };
  return (
    <>
      <div className="space-y-2">
        <div className="overflow-x-auto">
          <table className={cn(TABLE, "max-sm:[&_td]:pr-2 max-sm:[&_th]:pr-2")}>
            <thead>
              <tr className="border-b border-line-subtle text-fg-muted">
                <th scope="col">Model</th>
                <th scope="col">Best answer</th>
                <th scope="col">Quality</th>
                <th scope="col">Time</th>
                <th scope="col">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle">
              {models.map(({ candidate, best, quality, latencyMs, costUsd }) => (
                <tr key={candidate.candidateId}>
                  <th scope="row" className="min-w-28 text-fg sm:min-w-40">
                    {nameOf(candidate)} (Answer {candidate.blindLabel})
                  </th>
                  <td>{`${best} of ${judged}`}</td>
                  <td>{quality === undefined ? "Not rated" : `${Number(quality.toFixed(1))} of 4`}</td>
                  <td>{latencyMs === undefined ? UNKNOWN : formatDuration(latencyMs)}</td>
                  <td>{costUsd === undefined ? UNKNOWN : formatMoney(costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-fg-muted">
          Time is the average for one answer. Cost is for all of a model&apos;s answers together.
        </p>
      </div>
      <Section title="Prompt by prompt">
        <ul className="divide-y divide-line-subtle border-y border-line-subtle">
          {run.testIds.map((testId) => {
            const title = titleOf(testId);
            const notes = judgments.get(testId)?.notes;
            return (
              <li key={testId} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1 text-sm text-fg-secondary">
                  <p className="break-words text-base font-semibold text-fg">{title}</p>
                  <p>
                    {chosenFor(testId)}
                    {hasJudgmentDraft(run, [testId]) ? " Your change is not saved." : ""}
                  </p>
                  {notes ? <p className="whitespace-pre-wrap break-words">{notes}</p> : null}
                </div>
                {ready.includes(testId) ? (
                  <Button size="sm" aria-label={`Change: ${title}`} onClick={() => onChange(testId)}>
                    Change
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Section>
    </>
  );
}
