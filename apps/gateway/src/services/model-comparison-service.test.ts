import { describe, expect, it } from "vitest";
import type { ModelComparisonRun, PromptPackRunRecord, PromptPackTestRecord } from "@goatcitadel/contracts";
import { ModelComparisonService, type ModelComparisonRepositoryPort } from "./model-comparison-service.js";

const TWO_MODELS = [
  { providerId: "openai", model: "gpt-5" },
  { providerId: "anthropic", model: "claude" },
];
/** Leaves the models in the order they were typed, for tests that look one up by position. */
const asTyped = (upperBound: number) => upperBound - 1;

describe("ModelComparisonService", () => {
  it("mixes the models before they get their letters, so A is not always the first one typed", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      idFactory: idSequence("comparison-1"),
      randomIndex: () => 0,
      listPromptPackTests: async () => [testRecord("test-a")],
    });

    const run = await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS });

    expect(run.candidates.map(({ blindLabel, model }) => [blindLabel, model])).toEqual([
      ["A", "claude"],
      ["B", "gpt-5"],
    ]);
  });

  it("puts either model first when nothing fixes the order", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      listPromptPackTests: async () => [testRecord("test-a")],
    });

    const first = new Set<string | undefined>();
    for (let index = 0; index < 64; index += 1) {
      const run = await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS });
      first.add(run.candidates[0]?.model);
    }

    expect([...first].sort()).toEqual(["claude", "gpt-5"]);
  });

  it("keeps how the answers must be made, and only reuses answers made that way", async () => {
    const answer = (runId: string, executionStyle?: PromptPackRunRecord["executionStyle"]): PromptPackRunRecord => ({
      runId,
      packId: "pack-1",
      testId: "test-a",
      status: "completed",
      providerId: "openai",
      model: "gpt-5",
      executionStyle,
      responseText: runId,
      startedAt: "2026-06-05T12:00:00.000Z",
    });
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      randomIndex: asTyped,
      listPromptPackTests: async () => [testRecord("test-a")],
      listPromptPackRunsByTest: async () => [
        answer("full-agent", "agentic_surface"),
        answer("one-answer", "single_turn_harness"),
        answer("before-styles"),
      ],
    });
    const input = { packId: "pack-1", allTests: true, candidates: TWO_MODELS };

    const agentic = await service.createComparison({ ...input, executionStyle: "agentic_surface" });
    const plain = await service.createComparison(input);

    expect(agentic.candidates.map((candidate) => candidate.executionStyle)).toEqual([
      "agentic_surface",
      "agentic_surface",
    ]);
    expect(agentic.results[0]?.runId).toBe("full-agent");
    expect(agentic.advisory?.executionStyle).toBe("agentic_surface");
    expect(plain.candidates[0]?.executionStyle).toBe("single_turn_harness");
    expect(plain.results[0]?.runId).toBe("one-answer");
  });

  it("records what a reused answer cost, and claims no cost where none was recorded", async () => {
    const answered = (usage: object): PromptPackRunRecord => ({
      ...runsByTestId["test-b"]![0]!,
      trace: { completion: { status: "complete", repaired: false, usage } } as PromptPackRunRecord["trace"],
    });
    const resultFor = async (usage: object) => {
      const service = new ModelComparisonService({
        repository: new InMemoryModelComparisonRepository(),
        randomIndex: asTyped,
        listPromptPackTests: async () => [testRecord("test-b")],
        listPromptPackRunsByTest: async () => [answered(usage)],
      });
      return (await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS })).results;
    };

    const [reused, notRunYet] = await resultFor({ inputTokens: 120, outputTokens: 40, costUsd: 0.0125 });
    expect(reused).toMatchObject({ promptTokens: 120, completionTokens: 40, costUsd: 0.0125 });
    expect(notRunYet?.costUsd).toBeUndefined();
    // A subscription or a model on this computer sends no bill. That is not the same as free.
    expect((await resultFor({ inputTokens: 120, outputTokens: 40, costUsd: 0 }))[0]?.costUsd).toBeUndefined();
  });

  it("lists one pack's comparisons", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      idFactory: idSequence("first", "second"),
      listPromptPackTests: async () => [testRecord("test-a")],
    });
    await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS });
    await service.createComparison({ packId: "pack-2", allTests: true, candidates: TWO_MODELS });

    expect((await service.listComparisons(50, "pack-2")).items.map((run) => run.comparisonId)).toEqual(["second"]);
    expect((await service.listComparisons(50)).items).toHaveLength(2);
  });

  it("leaves the answers' text out of a pack's list, and says which answers are there", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      randomIndex: asTyped,
      listPromptPackTests: async () => [testRecord("test-b")],
      listPromptPackRunsByTest: async (testId) => runsByTestId[testId] ?? [],
    });
    const run = await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS });
    expect(run.results[0]?.responseText).toBeTruthy();

    const [listed] = (await service.listComparisons(50, "pack-1")).items;

    expect(listed?.results.map((result) => [result.answered, "responseText" in result])).toEqual([
      [true, false],
      [false, false],
    ]);
    expect((await service.getComparison(run.comparisonId)).results[0]?.responseText).toBe(run.results[0]?.responseText);
  });

  it("deletes a comparison, but not while it runs", async () => {
    const repository = new InMemoryModelComparisonRepository();
    const service = new ModelComparisonService({
      repository,
      idFactory: idSequence("finished", "running"),
      listPromptPackTests: async () => [testRecord("test-a")],
    });
    const input = { packId: "pack-1", allTests: true, candidates: TWO_MODELS };
    await service.createComparison(input);
    await service.createComparison(input);
    repository.setStatus("running", "running");

    await service.deleteComparison("finished");
    await expect(service.deleteComparison("running")).rejects.toThrow(/Stop this comparison/);
    await expect(service.deleteComparison("missing")).rejects.toThrow(/not found/);

    expect((await service.listComparisons()).items.map((run) => run.comparisonId)).toEqual(["running"]);
  });

  it("does not call a comparison running when the process that ran it is gone", async () => {
    let now = "2026-06-05T12:00:00.000Z";
    const repository = new InMemoryModelComparisonRepository();
    const service = new ModelComparisonService({
      repository,
      clock: () => new Date(now),
      idFactory: idSequence("comparison-1"),
      listPromptPackTests: async () => [testRecord("test-a")],
    });
    await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS });
    repository.setStatus("comparison-1", "running");

    now = "2026-06-05T12:04:59.000Z";
    expect((await service.getComparison("comparison-1")).status).toBe("running");
    now = "2026-06-05T12:05:01.000Z";
    for (const run of [await service.getComparison("comparison-1"), (await service.listComparisons()).items[0]]) {
      expect(run).toMatchObject({ status: "failed", error: "GoatCitadel stopped before every answer was in." });
    }

    await service.deleteComparison("comparison-1");
    expect((await service.listComparisons()).items).toEqual([]);
  });

  it("accepts a judgment that only says which answer is better, or that neither is", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      listPromptPackTests: async () => [testRecord("test-a")],
    });
    const run = await service.createComparison({ packId: "pack-1", allTests: true, candidates: TWO_MODELS });
    const winnerCandidateId = run.candidates[1]!.candidateId;

    const better = await service.addJudgment(run.comparisonId, { testId: "test-a", winnerCandidateId, scores: [] });
    const equal = await service.addJudgment(run.comparisonId, { testId: "test-a", scores: [] });

    expect(better).toMatchObject({ winnerCandidateId, scores: [] });
    expect(equal.winnerCandidateId).toBeUndefined();
  });

  it("creates blind comparisons from prompt-pack tests with stable labels and queued placeholders", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      clock: () => new Date("2026-06-05T12:00:00.000Z"),
      idFactory: idSequence("comparison-1"),
      listPromptPackTests: async () => [testRecord("test-a"), testRecord("test-b")],
    });

    const run = await service.createComparison({
      packId: "pack-1",
      allTests: true,
      candidates: [
        { providerId: "openai", model: "gpt-5" },
        { providerId: "local-ai-ollama", model: "llama3.2" },
      ],
    });

    expect(run.status).toBe("queued");
    expect(run.testIds).toEqual(["test-a", "test-b"]);
    expect(run.candidates.map((candidate) => candidate.blindLabel)).toEqual(["A", "B"]);
    expect(run.results).toHaveLength(4);
    expect(run.results[0]?.runId).toBeUndefined();
    expect(run.results[0]?.error).toBeUndefined();
    expect(run.advisory).toMatchObject({
      posture: "advisory_only",
      label: "MoA-style advisory comparison",
      candidateCount: 2,
      testCount: 2,
      resultCount: 4,
      responseCount: 0,
      missingResultCount: 4,
      judgmentCount: 0,
      recommendedNextAction: "run_prompt_pack",
    });
  });

  it("selects requested prompt-pack tests and links latest matching prompt-pack runs", async () => {
    const service = new ModelComparisonService({
      repository: new InMemoryModelComparisonRepository(),
      clock: () => new Date("2026-06-05T12:00:00.000Z"),
      idFactory: idSequence("comparison-1"),
      randomIndex: asTyped,
      listPromptPackTests: async () => [testRecord("test-a"), testRecord("test-b"), testRecord("test-c")],
      listPromptPackRunsByTest: async (testId) => runsByTestId[testId] ?? [],
    });

    const run = await service.createComparison({
      packId: "pack-1",
      testIds: ["test-b", "test-a", "test-b"],
      candidates: [
        { providerId: "openai", model: "gpt-5" },
        { providerId: "anthropic", model: "claude" },
      ],
    });

    expect(run.testIds).toEqual(["test-b", "test-a"]);
    const linked = run.results.find(
      (result) => result.testId === "test-b" && result.candidateId === run.candidates[0]?.candidateId,
    );
    expect(linked).toMatchObject({
      runId: "run-openai-test-b",
      responseText: "OpenAI answer for test B",
      latencyMs: 1250,
    });
    const placeholder = run.results.find(
      (result) => result.testId === "test-b" && result.candidateId === run.candidates[1]?.candidateId,
    );
    expect(placeholder?.runId).toBeUndefined();
    expect((await service.getComparison(run.comparisonId)).advisory).toMatchObject({
      responseCount: 1,
      missingResultCount: 3,
      recommendedNextAction: "run_prompt_pack",
    });
  });

  it("does not copy partial text from linked runs that have not finished", async () => {
    const unfinished = (status: PromptPackRunRecord["status"]): PromptPackRunRecord => ({
      runId: `run-${status}`,
      packId: "pack-1",
      testId: "test-a",
      status,
      providerId: "openai",
      model: "gpt-5",
      responseText: "partial text that must stay hidden",
      startedAt: "2026-06-05T12:00:00.000Z",
    });
    for (const status of ["approval_paused", "running", "queued", "failed"] as const) {
      const service = new ModelComparisonService({
        repository: new InMemoryModelComparisonRepository(),
        clock: () => new Date("2026-06-05T12:00:00.000Z"),
        idFactory: idSequence("comparison-1"),
        randomIndex: asTyped,
        listPromptPackTests: async () => [testRecord("test-a")],
        listPromptPackRunsByTest: async () => [unfinished(status)],
      });
      const run = await service.createComparison({
        packId: "pack-1",
        testIds: ["test-a"],
        candidates: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "anthropic", model: "claude" },
        ],
      });
      const linked = run.results.find((result) => result.candidateId === run.candidates[0]?.candidateId);
      expect(linked?.runId).toBe(`run-${status}`);
      expect(linked?.responseText).toBeUndefined();
      expect(run.advisory?.responseCount).toBe(0);
    }
  });

  it("persists judgments only for comparison tests and candidates", async () => {
    const repository = new InMemoryModelComparisonRepository();
    const service = new ModelComparisonService({
      repository,
      clock: () => new Date("2026-06-05T12:00:00.000Z"),
      idFactory: idSequence("cmp", "judgment-1"),
      listPromptPackTests: async () => [testRecord("test-a")],
    });
    const run = await service.createComparison({
      packId: "pack-1",
      allTests: true,
      candidates: [
        { providerId: "openai", model: "gpt-5" },
        { providerId: "anthropic", model: "claude" },
      ],
    });

    const judgment = await service.addJudgment(run.comparisonId, {
      testId: "test-a",
      winnerCandidateId: run.candidates[0]?.candidateId,
      scores: run.candidates.map((candidate) => ({ candidateId: candidate.candidateId, quality: 3 })),
      reviewerId: "operator",
    });

    expect(judgment.judgmentId).toBe("judgment-1");
    expect(await service.getComparison(run.comparisonId)).toMatchObject({
      judgments: [
        expect.objectContaining({
          judgmentId: judgment.judgmentId,
          testId: "test-a",
          reviewerId: "operator",
        }),
      ],
      advisory: {
        judgmentCount: 1,
        recommendedNextAction: "run_prompt_pack",
      },
    });
    await expect(
      service.addJudgment(run.comparisonId, {
        testId: "missing-test",
        scores: [],
      }),
    ).rejects.toThrow(/testId/);
    await expect(
      service.addJudgment(run.comparisonId, {
        testId: "test-a",
        scores: [
          { candidateId: run.candidates[0]!.candidateId, quality: 2 },
          { candidateId: run.candidates[0]!.candidateId, quality: 3 },
        ],
      }),
    ).rejects.toThrow(/duplicated/);
  });
});

const runsByTestId: Record<string, PromptPackRunRecord[]> = {
  "test-b": [
    {
      runId: "run-openai-test-b",
      packId: "pack-1",
      testId: "test-b",
      status: "completed",
      providerId: "openai",
      model: "gpt-5",
      responseText: "OpenAI answer for test B",
      startedAt: "2026-06-05T12:00:00.000Z",
      finishedAt: "2026-06-05T12:00:01.250Z",
    },
  ],
};

class InMemoryModelComparisonRepository implements ModelComparisonRepositoryPort {
  private readonly runs = new Map<string, ModelComparisonRun>();

  async create(run: ModelComparisonRun): Promise<ModelComparisonRun> {
    this.runs.set(run.comparisonId, cloneRun(run));
    return await this.get(run.comparisonId);
  }

  async get(comparisonId: string): Promise<ModelComparisonRun> {
    const run = this.runs.get(comparisonId);
    if (!run) {
      throw new Error("not found");
    }
    return cloneRun(run);
  }

  async list(_limit?: number, packId?: string): Promise<ModelComparisonRun[]> {
    return Array.from(this.runs.values())
      .filter((run) => !packId || run.packId === packId)
      .map(cloneRun);
  }

  async delete(comparisonId: string, abandonedBefore: string): Promise<boolean> {
    const run = this.runs.get(comparisonId);
    if (run?.status === "running" && run.updatedAt >= abandonedBefore) return false;
    return this.runs.delete(comparisonId);
  }

  setStatus(comparisonId: string, status: ModelComparisonRun["status"]): void {
    this.runs.set(comparisonId, { ...this.runs.get(comparisonId)!, status });
  }

  async addJudgment(comparisonId: string, judgment: ModelComparisonRun["judgments"][number]) {
    const run = await this.get(comparisonId);
    run.judgments.push(judgment);
    run.updatedAt = judgment.createdAt;
    this.runs.set(comparisonId, cloneRun(run));
    return judgment;
  }
}

function cloneRun(run: ModelComparisonRun): ModelComparisonRun {
  return JSON.parse(JSON.stringify(run)) as ModelComparisonRun;
}

function idSequence(...ids: string[]): () => string {
  let index = 0;
  return () => ids[index++] ?? `id-${index}`;
}

function testRecord(testId: string): PromptPackTestRecord {
  return {
    testId,
    packId: "pack-1",
    code: testId,
    name: testId,
    prompt: "Prompt",
    expectedBehavior: "Expected",
    tags: [],
    createdAt: "2026-06-05T12:00:00.000Z",
    updatedAt: "2026-06-05T12:00:00.000Z",
  } as PromptPackTestRecord;
}
