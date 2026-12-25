import type { PromptPackLatestAssessmentRecordV2, PromptPackRunRecord } from "@goatcitadel/contracts";
import type { TestResultFilter } from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";
import { classifyTestResultCategory } from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";
import type { PromptPackTestOutcomeSummary } from "../../../../features/prompt-packs/PromptPacksWorkbenchPage.helpers";

type Result = Exclude<TestResultFilter, "all">;

/** What each result is called, and the dot beside it. The words carry the meaning; the colour only repeats it. */
export const RESULT_WORDS: Readonly<Record<Result, { label: string; dot: string }>> = {
  passing: { label: "Passed", dot: "bg-status-done" },
  score_failed: { label: "Did not pass", dot: "bg-status-failed" },
  review: { label: "Needs your review", dot: "bg-status-waiting" },
  needs_score: { label: "Needs a score", dot: "bg-status-waiting" },
  run_failed: { label: "Did not finish", dot: "bg-status-failed" },
  approval_paused: { label: "Waiting for you", dot: "bg-status-waiting" },
  not_run: { label: "Not run yet", dot: "bg-line-control" },
};
export const RESULT_ORDER = [
  "passing",
  "review",
  "needs_score",
  "score_failed",
  "run_failed",
  "approval_paused",
  "not_run",
] as const satisfies readonly Result[];

export const outOf100 = (score: number) => `${Number(score.toFixed(1))} out of 100`;

export function describeResult(run?: PromptPackRunRecord, assessment?: PromptPackLatestAssessmentRecordV2) {
  if (run?.status === "queued" || run?.status === "running") return { label: "Running…", dot: "bg-status-running" };
  const result = classifyTestResultCategory(run, assessment);
  const { label, dot } = RESULT_WORDS[result];
  if (result !== "passing" && result !== "score_failed" && result !== "review") return { label, dot };
  const score = assessment?.autoScore
    ? outOf100(assessment.autoScore.weightedScore)
    : assessment?.legacyScore
      ? `${assessment.legacyScore.totalScore} out of 10`
      : null;
  // Your own final result outranks the automatic score, so a low score beside "Passed" needs its reason.
  const yours = assessment?.humanReview?.overrideVerdict ? "your review" : null;
  return { label: [label, score, yours].filter(Boolean).join(" · "), dot };
}

/** A pack's results as a headline and the sentence that accounts for the rest. */
export function summarizeResults(summary: PromptPackTestOutcomeSummary, total: number) {
  if (total === 0) return { headline: "No prompts", rest: "This pack has no prompts to run." };
  if (summary.notRunCount === total) return { headline: "Not run yet", rest: "Run all to see how the model does." };
  if (summary.passingCount === total)
    return { headline: total === 1 ? "The prompt passed" : `All ${total} passed`, rest: "" };
  const parts = [
    [summary.reviewCount, "needs your review", "need your review"],
    [summary.needsScoreCount, "needs a score", "need a score"],
    [summary.scoreFailureCount, "did not pass", "did not pass"],
    [summary.runFailureCount, "did not finish", "did not finish"],
    [summary.approvalPausedCount, "is waiting for you", "are waiting for you"],
    [summary.notRunCount, "is not run yet", "are not run yet"],
  ] as const;
  return {
    headline: `${summary.passingCount} of ${total} passed`,
    rest: `${parts
      .filter(([count]) => count > 0)
      .map(([count, one, many]) => `${count} ${count === 1 ? one : many}`)
      .join(", ")}.`,
  };
}

/** "<LOCAL PATH>" in a prompt is "LOCAL PATH" to fill in. */
export const fillInName = (token: string) => token.replace(/^<(.+)>$/u, "$1");

const plural = (count: string, one: string) => `${count} ${one}${count === "1" ? "" : "s"}`;
const ENDED: Readonly<Record<string, string>> = { completed: "finished", cancelled: "stopped" };

/** The state's messages also serve Classic, in its own terms. Here they read in this page's words. */
const PLAIN: readonly (readonly [RegExp, (...parts: string[]) => string])[] = [
  [
    /^Run all started in background: \S+?\.(?: Skipped (\d+) .*)?$/u,
    (skipped) =>
      skipped ? `Started. ${plural(skipped, "prompt")} left out, because something must be filled in first.` : "",
  ],
  [/^(?:Benchmark|Replay regression) started: .*$/u, () => ""],
  [/^Benchmark stopped: .*$/u, () => "Stopped. Finished answers are kept."],
  [/^Benchmark (completed|failed|cancelled): .*$/u, (end) => `The run ${ENDED[end] ?? "did not finish"}.`],
  [/^Replay regression (\w+): .*$/u, (end) => `The repeat ${ENDED[end] ?? "did not finish"}.`],
  [
    /^Auto-scored (\d+) run\(s\); skipped (\d+)\.(?: (\d+) failed\.)?$/u,
    (count, skipped, failed) => {
      const left = Number(skipped) - Number(failed ?? 0);
      return [
        `Scored ${plural(count, "answer")}.`,
        failed ? `${plural(failed, "answer")} could not be scored.` : "",
        left > 0 ? `${plural(String(left), "prompt")} left out: already scored, or no answer to score.` : "",
      ]
        .filter(Boolean)
        .join(" ");
    },
  ],
  [/^Auto-scored (\S+): (\S+)\/100 \((\w+)\)\.$/u, (code, score) => `Scored ${code}: ${outOf100(Number(score))}.`],
  [/^(Ran \S+\.) Auto-scored (\S+)\/100 \(\w+\)\.$/u, (ran, score) => `${ran} It scored ${outOf100(Number(score))}.`],
  [
    /^Reset complete: removed (\d+) run\(s\) and (\d+) score\(s\)\.$/u,
    (runs, scores) => `Cleared ${plural(runs, "run")} and ${plural(scores, "score")}.`,
  ],
  [/^Retune campaign \S+ created .*$/u, () => "Tuning test set up. Its prompts and models are now fixed."],
  [/^A\/A measurement started .*$/u, () => "Measuring normal variation."],
  [/^Candidate measurement started\. .*$/u, () => "Testing the change. Whether to use it stays your decision."],
  [/^Retune campaign cancelled\.$/u, () => "Tuning test cancelled."],
  [
    /^Candidate marked (\w+)\. .*$/u,
    (decision) => `Marked as ${decision === "inconclusive" ? "can't tell" : decision}. The prompt was not changed.`,
  ],
  [/^Imported (\d+) tests\.$/u, (count) => `Imported ${plural(count, "prompt")}.`],
  [/^Saved prompt-pack log to (.*)$/u, (path) => `Report saved to ${path}`],
  [
    /^Missing placeholder values for (\S+): (.*)\.$/u,
    (code, names) =>
      `${code} needs this filled in first: ${names.split(", ").map(fillInName).join(", ")}. Open the prompt to add it.`,
  ],
  [/^Run all needs a selected provider\/model lane\.$/u, () => "Choose a provider and model in Run settings first."],
  [
    /^Run all has no runnable tests .*$/u,
    () => "Every prompt needs something filled in first. Open a prompt to add it.",
  ],
  [/^(?:Benchmark|Replay regression) needs at least one test code\.$/u, () => "Enter at least one prompt code."],
  [/^Benchmark needs at least one provider\/model entry.*$/u, () => "Enter at least one model, as provider/model."],
  [/^Retuning needs at least one test code .*$/u, () => "Enter prompt codes and a model under Compare models first."],
  [/^Select at least one reset option.*$/u, () => "Choose what to clear: runs, scores or both."],
  // The page says this itself, in place of the pack.
  [/^The requested prompt pack is unavailable\. /u, () => ""],
  [/^The requested run evidence is unavailable/u, () => "This saved run is not available in this pack."],
  [/^Paste prompt-pack markdown first\.$/u, () => "Paste the pack first."],
  [
    /^This draft belongs to an earlier run\..*$/u,
    () => "You wrote this review for an earlier answer. Read this one first.",
  ],
];

export function plainMessage(message: string | null): string {
  if (!message) return "";
  for (const [pattern, words] of PLAIN) {
    const match = pattern.exec(message);
    if (match) return words(...match.slice(1));
  }
  return message;
}
