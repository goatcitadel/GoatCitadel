import type {
  ModelComparisonCandidate,
  ModelComparisonCreateRequest,
  ModelComparisonPromptResult,
  ModelComparisonRun,
  PromptPackExecutionStyle,
  PromptPackTestRecord,
} from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import {
  extractPromptPlaceholders,
  parseBenchmarkTestCodes,
} from "@goatcitadel/mission-control-shared/pages/prompt-lab/prompt-lab-helpers";

/** What one comparison request may name. Each model gets a letter, and a page can show only so many answers. */
const FEWEST_MODELS = 2;
const MOST_MODELS = 10;

export const isComparing = (run: ModelComparisonRun) => run.status === "queued" || run.status === "running";

/** A list leaves an answer's text out and says instead whether there is one. */
export const isAnswered = (result: ModelComparisonPromptResult) =>
  !result.error?.trim() && (result.answered ?? Boolean(result.responseText?.trim()));

/** "3 of 6 answers in" */
export const answersIn = (run: ModelComparisonRun) =>
  `${run.results.filter(isAnswered).length} of ${plural(run.results.length, "answer")} in`;

/** One prompt's answers that are in, in the order of their letters. */
export function answersTo(run: ModelComparisonRun, testId: string) {
  return run.candidates.flatMap((candidate) => {
    const result = run.results.find((item) => item.testId === testId && item.candidateId === candidate.candidateId);
    return result && isAnswered(result) ? [{ candidate, result }] : [];
  });
}

/**
 * Each prompt's judgment that counts. They are kept oldest first, and a changed one is added at the end. One from before
 * the last of its answers came in does not count: that answer was never looked at.
 */
export const latestJudgments = (run: ModelComparisonRun) =>
  new Map(
    run.judgments
      .filter(
        ({ testId, createdAt }) =>
          !run.results.some((result) => result.testId === testId && (result.answeredAt ?? "") > createdAt),
      )
      .map((judgment) => [judgment.testId, judgment]),
  );

/**
 * Which prompts can be judged. While answers are still coming in, a prompt waits for all of its own. After that, two
 * are enough to choose between.
 */
export function judgingOf(run: ModelComparisonRun) {
  const needed = isComparing(run) ? run.candidates.length : FEWEST_MODELS;
  const ready = run.testIds.filter((testId) => answersTo(run, testId).length >= needed);
  const judgments = latestJudgments(run);
  const next = ready.find((testId) => !judgments.has(testId));
  return {
    ready,
    judged: ready.filter((testId) => judgments.has(testId)).length,
    next,
    finished: !isComparing(run) && ready.length > 0 && next === undefined,
  };
}

/** What a pack's list says about a comparison, and the dot beside it. The words carry the meaning. */
export function describeComparison(run: ModelComparisonRun, nameOf: (candidate: ModelComparisonCandidate) => string) {
  if (run.status === "queued") return { label: "Not started", dot: "bg-line-control" };
  if (run.status === "running") return { label: answersIn(run), dot: "bg-status-running" };
  const { ready, judged, finished } = judgingOf(run);
  if (!ready.length)
    return run.status === "cancelled"
      ? { label: "Stopped", dot: "bg-line-control" }
      : { label: "No answers to compare", dot: "bg-status-failed" };
  if (!finished) return { label: `${judged} of ${ready.length} judged`, dot: "bg-status-waiting" };
  const { winner } = scoreComparison(run);
  return { label: winner ? `${nameOf(winner)} did best` : "A draw", dot: "bg-status-done" };
}

/** How each model did, the best first. `winner` is the one that had the best answer most often, if only one did. */
export function scoreComparison(run: ModelComparisonRun) {
  const { ready } = judgingOf(run);
  const latest = latestJudgments(run);
  const judgments = ready.flatMap((testId) => latest.get(testId) ?? []);
  const models = run.candidates
    .map((candidate) => {
      const results = run.results.filter((result) => result.candidateId === candidate.candidateId);
      // The time is compared on the prompts that were judged. The cost is for everything the model was asked.
      const compared = results.filter((result) => ready.includes(result.testId) && isAnswered(result));
      const ratings = judgments.flatMap(
        ({ scores }) => scores.find((score) => score.candidateId === candidate.candidateId)?.quality ?? [],
      );
      return {
        candidate,
        best: judgments.filter((judgment) => judgment.winnerCandidateId === candidate.candidateId).length,
        quality: average(ratings),
        latencyMs: average(compared.flatMap((result) => result.latencyMs ?? [])),
        costUsd: totalIfKnown(results.map((result) => result.costUsd)),
      };
    })
    .sort((left, right) => right.best - left.best || (right.quality ?? -1) - (left.quality ?? -1));
  const [first, second] = models;
  const winner = first && first.best > (second?.best ?? 0) ? first.candidate : undefined;
  return { models, judged: judgments.length, winner };
}

const average = (values: readonly number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;

/** A sum that leaves something out would look like the whole cost, so one unknown makes it unknown. */
const totalIfKnown = (values: readonly (number | undefined)[]) =>
  values.reduce<number | undefined>(
    (sum, value) => (sum === undefined || value === undefined ? undefined : sum + value),
    0,
  );

export interface ComparisonRequestInput {
  packId: string;
  /** What is written under Prompts and under Models. */
  codes: string;
  models: string;
  tests: readonly Pick<PromptPackTestRecord, "testId" | "code" | "prompt">[];
  /** The providers set up here. Empty when they could not be read, and then none is called unknown. */
  providerIds: readonly string[];
  executionStyle: PromptPackExecutionStyle;
}

/** The comparison to ask for, or the first thing to change in what was written. */
export function readComparisonRequest(
  input: ComparisonRequestInput,
): { request: ModelComparisonCreateRequest; problem?: undefined } | { problem: string; request?: undefined } {
  const codes = parseBenchmarkTestCodes(input.codes);
  if (!codes.length) return { problem: "Enter at least one prompt code." };
  const found = codes.map((code) => input.tests.find((test) => test.code.toLowerCase() === code.toLowerCase()));
  const unknown = codes.filter((_code, index) => !found[index]);
  if (unknown.length === 1) return { problem: `This pack has no prompt with the code ${unknown[0]}.` };
  if (unknown.length) return { problem: `This pack has no prompts with the codes ${unknown.join(", ")}.` };
  const tests = [...new Set(found.flatMap((test) => test ?? []))];
  const open = tests.filter((test) => extractPromptPlaceholders(test.prompt).length).map((test) => test.code);
  if (open.length === 1)
    return { problem: `${open[0]} needs something filled in first. Take it out to compare the others.` };
  if (open.length)
    return { problem: `${open.join(", ")} need something filled in first. Take them out to compare the others.` };

  const lines = [
    ...new Set(
      input.models
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
  const wrong = lines.find((line) => !/^[^/\s][^/]*\/\s*\S/u.test(line));
  if (wrong !== undefined) return { problem: `“${wrong}” is not written as provider/model.` };
  const candidates = lines.map((line) => {
    const slash = line.indexOf("/");
    return { providerId: line.slice(0, slash).trim(), model: line.slice(slash + 1).trim() };
  });
  const stranger = candidates.find(
    ({ providerId }) => input.providerIds.length > 0 && !input.providerIds.includes(providerId),
  );
  if (stranger) return { problem: `There is no provider called ${stranger.providerId} here. Check the spelling.` };
  if (candidates.length > MOST_MODELS) return { problem: "Enter at most ten models." };
  if (candidates.length < FEWEST_MODELS)
    return { problem: "Enter at least two models, one per line, as provider/model." };
  return {
    request: {
      packId: input.packId,
      testIds: tests.map((test) => test.testId),
      candidates,
      executionStyle: input.executionStyle,
    },
  };
}
