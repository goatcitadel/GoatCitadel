import { randomInt, randomUUID } from "node:crypto";
import type {
  ModelComparisonCreateRequest,
  ModelComparisonAdvisoryNextAction,
  ModelComparisonJudgment,
  ModelComparisonJudgeRequest,
  ModelComparisonPromptResult,
  ModelComparisonRun,
  PromptPackExecutionStyle,
  PromptPackRunRecord,
  PromptPackTestRecord,
} from "@goatcitadel/contracts";
import { ConflictError, ValidationError } from "@goatcitadel/contracts";

/** A `running` record not renewed for this long is presumed orphaned by a dead process. */
export const COMPARISON_RUN_LEASE_TTL_MS = 5 * 60_000;
const DEFAULT_EXECUTION_STYLE: PromptPackExecutionStyle = "single_turn_harness";

export interface ModelComparisonRepositoryPort {
  create(run: ModelComparisonRun): Promise<ModelComparisonRun>;
  get(comparisonId: string): Promise<ModelComparisonRun>;
  list(limit?: number, packId?: string): Promise<ModelComparisonRun[]>;
  /** False when there is no such run, or it is running and was renewed at or after `abandonedBefore`. */
  delete(comparisonId: string, abandonedBefore: string): Promise<boolean>;
  addJudgment(comparisonId: string, judgment: ModelComparisonJudgment): Promise<ModelComparisonJudgment>;
}

export interface ModelComparisonServiceDependencies {
  repository: ModelComparisonRepositoryPort;
  listPromptPackTests: (packId: string, limit?: number) => Promise<PromptPackTestRecord[]>;
  listPromptPackRunsByTest?: (testId: string, limit?: number) => Promise<PromptPackRunRecord[]>;
  clock?: () => Date;
  idFactory?: () => string;
  /** A random whole number from 0 up to, but not including, `upperBound`. */
  randomIndex?: (upperBound: number) => number;
}

export class ModelComparisonService {
  public constructor(private readonly deps: ModelComparisonServiceDependencies) {}

  public async createComparison(input: ModelComparisonCreateRequest): Promise<ModelComparisonRun> {
    if (input.candidates.length < 2) {
      throw new ValidationError({ field: "candidates", message: "At least two model candidates are required." });
    }
    const now = this.now().toISOString();
    const comparisonId = this.newId();
    const selectedTests = await this.resolvePromptPackTests(input);
    const testIds = selectedTests.map((test) => test.testId);
    // Mixed before anything is numbered: a letter in typing order would tell the judge which model it is.
    const mixed = shuffle(input.candidates, this.deps.randomIndex ?? randomInt);
    const candidates = assignBlindLabels(mixed).map((candidate, index) => ({
      candidateId: `${comparisonId}:candidate:${index + 1}`,
      providerId: candidate.providerId,
      model: candidate.model,
      blindLabel: candidate.blindLabel,
      executionStyle: input.executionStyle ?? DEFAULT_EXECUTION_STYLE,
    }));
    const run: ModelComparisonRun = {
      comparisonId,
      packId: input.packId,
      status: "queued",
      title: input.title?.trim() || `Blind model comparison for ${input.packId}`,
      candidates,
      testIds,
      results: await this.buildResultPlaceholders(comparisonId, input.packId, selectedTests, candidates),
      judgments: [],
      createdAt: now,
      updatedAt: now,
    };
    return this.present(await this.deps.repository.create(run));
  }

  /** One pack's list says which answers are there, without their text: a pack can hold a lot of it. */
  public async listComparisons(limit = 50, packId?: string): Promise<{ items: ModelComparisonRun[] }> {
    const runs = (await this.deps.repository.list(limit, packId)).map((run) => this.present(run));
    return { items: packId ? runs.map(withoutAnswerText) : runs };
  }

  public async getComparison(comparisonId: string): Promise<ModelComparisonRun> {
    return this.present(await this.read(comparisonId));
  }

  public async deleteComparison(comparisonId: string): Promise<void> {
    const abandonedBefore = new Date(this.now().getTime() - COMPARISON_RUN_LEASE_TTL_MS).toISOString();
    if (await this.deps.repository.delete(comparisonId, abandonedBefore)) return;
    // Nothing was deleted: either there is no such comparison, which this reports, or it is still running.
    await this.read(comparisonId);
    throw new ConflictError({ message: "Stop this comparison before you delete it." });
  }

  public async addJudgment(comparisonId: string, input: ModelComparisonJudgeRequest): Promise<ModelComparisonJudgment> {
    const run = await this.read(comparisonId);
    const candidateIds = new Set(run.candidates.map((candidate) => candidate.candidateId));
    if (!run.testIds.includes(input.testId)) {
      throw new ValidationError({ field: "testId", message: "Judgment testId is not part of the comparison." });
    }
    if (input.winnerCandidateId && !candidateIds.has(input.winnerCandidateId)) {
      throw new ValidationError({
        field: "winnerCandidateId",
        message: "Winner candidate is not part of the comparison.",
      });
    }
    const seenScoreCandidateIds = new Set<string>();
    for (const score of input.scores) {
      if (!candidateIds.has(score.candidateId)) {
        throw new ValidationError({ field: "scores", message: "Score candidate is not part of the comparison." });
      }
      if (seenScoreCandidateIds.has(score.candidateId)) {
        throw new ValidationError({ field: "scores", message: "Score candidate is duplicated." });
      }
      seenScoreCandidateIds.add(score.candidateId);
    }
    const judgment: ModelComparisonJudgment = {
      judgmentId: this.newId(),
      testId: input.testId,
      winnerCandidateId: input.winnerCandidateId,
      scores: input.scores,
      notes: input.notes?.trim() || undefined,
      reviewerId: input.reviewerId?.trim() || undefined,
      createdAt: this.now().toISOString(),
    };
    return await this.deps.repository.addJudgment(comparisonId, judgment);
  }

  private async resolvePromptPackTests(input: ModelComparisonCreateRequest): Promise<PromptPackTestRecord[]> {
    const direct = [...new Set((input.testIds ?? []).map((testId) => testId.trim()).filter(Boolean))];
    const tests = await this.deps.listPromptPackTests(input.packId, 2000);
    if (input.allTests) {
      if (tests.length > 0) {
        return tests.slice(0, 200);
      }
      throw new ValidationError({
        field: "testIds",
        message: "The selected prompt pack has no visible tests.",
      });
    }
    if (direct.length > 0) {
      const byId = new Map(tests.map((test) => [test.testId, test]));
      return direct.slice(0, 200).map((testId) => {
        const test = byId.get(testId);
        if (!test) {
          throw new ValidationError({
            field: "testIds",
            message: `Prompt-pack test ${testId} is not part of ${input.packId}.`,
          });
        }
        return test;
      });
    }
    throw new ValidationError({
      field: "testIds",
      message: "Choose testIds or use a prompt pack with visible tests.",
    });
  }

  private async buildResultPlaceholders(
    comparisonId: string,
    packId: string,
    tests: PromptPackTestRecord[],
    candidates: ModelComparisonRun["candidates"],
  ): Promise<ModelComparisonPromptResult[]> {
    const resultGroups = await Promise.all(
      tests.map(async (test) => {
        const runs = (await this.deps.listPromptPackRunsByTest?.(test.testId, 1000)) ?? [];
        return candidates.map((candidate) => {
          const linkedRun = runs.find(
            (run) =>
              run.packId === packId &&
              run.testId === test.testId &&
              run.providerId === candidate.providerId &&
              run.model === candidate.model &&
              (run.executionStyle ?? DEFAULT_EXECUTION_STYLE) === candidate.executionStyle,
          );
          return buildResultPlaceholder(comparisonId, test.testId, candidate.candidateId, linkedRun);
        });
      }),
    );
    return resultGroups.flat();
  }

  private async read(comparisonId: string): Promise<ModelComparisonRun> {
    return await this.deps.repository.get(comparisonId);
  }

  private now(): Date {
    return this.deps.clock?.() ?? new Date();
  }

  private newId(): string {
    return this.deps.idFactory?.() ?? randomUUID();
  }

  /** The stored run, except that one whose process is gone is not called running: nothing would ever finish it. */
  private present(run: ModelComparisonRun): ModelComparisonRun {
    const abandoned = run.status === "running" && isComparisonLeaseExpired(run, this.now());
    const current: ModelComparisonRun = abandoned
      ? { ...run, status: "failed", error: "GoatCitadel stopped before every answer was in." }
      : run;
    return { ...current, advisory: buildModelComparisonAdvisory(current) };
  }
}

export function isComparisonLeaseExpired(run: Pick<ModelComparisonRun, "updatedAt">, now: Date): boolean {
  const updatedAtMs = Date.parse(run.updatedAt);
  return !Number.isFinite(updatedAtMs) || now.getTime() - updatedAtMs > COMPARISON_RUN_LEASE_TTL_MS;
}

function withoutAnswerText(run: ModelComparisonRun): ModelComparisonRun {
  return {
    ...run,
    results: run.results.map(({ responseText, ...result }) => ({ ...result, answered: Boolean(responseText?.trim()) })),
  };
}

function shuffle<T>(items: readonly T[], randomIndex: (upperBound: number) => number): T[] {
  const mixed = [...items];
  for (let index = mixed.length - 1; index > 0; index -= 1) {
    const other = randomIndex(index + 1);
    [mixed[index], mixed[other]] = [mixed[other]!, mixed[index]!];
  }
  return mixed;
}

function assignBlindLabels(
  candidates: ModelComparisonCreateRequest["candidates"],
): Array<ModelComparisonCreateRequest["candidates"][number] & { blindLabel: string }> {
  const labels = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  return candidates.map((candidate, index) => ({
    ...candidate,
    blindLabel: labels[index] ?? `M${index + 1}`,
  }));
}

function buildResultPlaceholder(
  comparisonId: string,
  testId: string,
  candidateId: string,
  linkedRun?: PromptPackRunRecord,
): ModelComparisonPromptResult {
  return {
    resultId: `${comparisonId}:${testId}:${candidateId}`,
    testId,
    candidateId,
    runId: linkedRun?.runId,
    // Only completed runs publish text; unfinished or failed runs (including those paused for approval) may hold partial text; blind judges must not see it.
    responseText: isRunSettled(linkedRun) ? linkedRun?.responseText?.trim() || undefined : undefined,
    latencyMs: computeRunLatencyMs(linkedRun),
    ...readRunUsage(linkedRun),
    error: linkedRun?.error ?? (linkedRun?.status === "failed" ? "Prompt-pack run failed." : undefined),
  };
}

/**
 * What one answer used, as its own turn recorded it. A subscription or a model on this computer sends no bill, and
 * records 0: that is an unknown cost, not a free answer.
 */
export function readRunUsage(
  run?: PromptPackRunRecord,
): Pick<ModelComparisonPromptResult, "promptTokens" | "completionTokens" | "costUsd"> {
  const usage = run?.trace?.completion?.usage;
  return {
    promptTokens: usage?.inputTokens,
    completionTokens: usage?.outputTokens,
    costUsd: usage?.costUsd || undefined,
  };
}

function isRunSettled(run?: PromptPackRunRecord): boolean {
  return run?.status === "completed";
}

export function computeRunLatencyMs(run?: PromptPackRunRecord): number | undefined {
  if (!run?.finishedAt) {
    return undefined;
  }
  const startedAt = Date.parse(run.startedAt);
  const finishedAt = Date.parse(run.finishedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) {
    return undefined;
  }
  return Math.max(0, finishedAt - startedAt);
}

export function buildModelComparisonAdvisory(run: ModelComparisonRun): ModelComparisonRun["advisory"] {
  const responseCount = run.results.filter((result) => Boolean(result.responseText?.trim())).length;
  const errorCount = run.results.filter((result) => Boolean(result.error?.trim())).length;
  const missingResultCount = Math.max(0, run.results.length - responseCount - errorCount);
  const recommendedNextAction = resolveAdvisoryNextAction(run, responseCount, missingResultCount);
  return {
    posture: "advisory_only",
    label: "MoA-style advisory comparison",
    summary: `${run.candidates.length} candidate model${run.candidates.length === 1 ? "" : "s"} across ${
      run.testIds.length
    } prompt-pack test${run.testIds.length === 1 ? "" : "s"}; ${responseCount}/${run.results.length} responses are available for blind review.`,
    executionStyle: run.candidates[0]?.executionStyle ?? DEFAULT_EXECUTION_STYLE,
    candidateCount: run.candidates.length,
    testCount: run.testIds.length,
    resultCount: run.results.length,
    responseCount,
    missingResultCount,
    judgmentCount: run.judgments.length,
    recommendedNextAction,
    safetyNotes: [
      "This record compares prompt-pack outputs, linked from earlier runs or produced by live runs, and operator judgments.",
      "Start the comparison to run each prompt-pack test once per candidate through the governed prompt-pack runner.",
      "Comparing does not change routing by itself.",
    ],
  };
}

function resolveAdvisoryNextAction(
  run: ModelComparisonRun,
  responseCount: number,
  missingResultCount: number,
): ModelComparisonAdvisoryNextAction {
  if (run.results.length === 0 || missingResultCount > 0) {
    return "run_prompt_pack";
  }
  if (responseCount > 0 && run.judgments.length === 0) {
    return "save_judgment";
  }
  if (run.judgments.length > 0) {
    return "ready_for_synthesis";
  }
  return "review_outputs";
}
