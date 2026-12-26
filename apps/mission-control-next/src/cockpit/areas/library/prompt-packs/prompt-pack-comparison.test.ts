import { describe, expect, it, vi } from "vitest";
import {
  describeComparison,
  judgingOf,
  readComparisonRequest,
  scoreComparison,
  type ComparisonRequestInput,
} from "./prompt-pack-comparison";
import { comparison, judgment, tests, withoutAnswers } from "./prompt-packs-fixture";

vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({}));

const nameOf = (candidate: { model: string }) => candidate.model;
const label = (run: ReturnType<typeof comparison>) => describeComparison(run, nameOf).label;

describe("what a pack's list says about a comparison", () => {
  it("follows it from its answers to its winner", () => {
    const running = withoutAnswers(comparison({ status: "running" }), "t1:cB", "t3:cA", "t3:cB");
    expect(label(comparison({ status: "queued" }))).toBe("Not started");
    expect(label(running)).toBe("3 of 6 answers in");
    expect(label(comparison())).toBe("0 of 3 judged");
    expect(label(comparison({ judgments: [judgment("t0", "cA")] }))).toBe("1 of 3 judged");
    expect(label(comparison({ judgments: [judgment("t0", "cA"), judgment("t1", "cB"), judgment("t3", "cB")] }))).toBe(
      "gpt-5 did best",
    );
    expect(label(comparison({ judgments: [judgment("t0", "cA"), judgment("t1", "cB"), judgment("t3")] }))).toBe(
      "A draw",
    );
  });

  it("does not ask for prompts that have fewer than two answers", () => {
    const missing = withoutAnswers(comparison({ status: "failed" }), "t1:cB");
    expect(label(missing)).toBe("0 of 2 judged");
    expect(label({ ...missing, judgments: [judgment("t0", "cA"), judgment("t3", "cA")] })).toBe(
      "claude-opus-5 did best",
    );
    const none = withoutAnswers(comparison({ status: "failed" }), "t0:cA", "t1:cB", "t3:cA");
    expect(label(none)).toBe("No answers to compare");
    expect(label({ ...none, status: "cancelled" })).toBe("Stopped");
  });

  it("knows an answer is there when the list leaves its text out", () => {
    const run = comparison();
    const listed = {
      ...run,
      results: run.results.map(({ responseText: _text, ...result }) => ({ ...result, answered: true })),
    };
    expect(label(listed)).toBe("0 of 3 judged");
  });
});

describe("judging", () => {
  it("offers a prompt as soon as all its answers are in, and starts at the first one not judged", () => {
    const run = withoutAnswers(comparison({ status: "running", judgments: [judgment("t0", "cA")] }), "t3:cA");
    expect(judgingOf(run)).toMatchObject({ ready: ["t0", "t1"], next: "t1", finished: false });
  });

  it("waits for an answer that is being fetched again, even though it failed before", () => {
    const run = withoutAnswers(comparison({ status: "running" }), "t0:cB");
    const retried = {
      ...run,
      results: run.results.map((item) => (item.responseText ? item : { ...item, error: "x" })),
    };
    expect(judgingOf(retried).ready).toEqual(["t1", "t3"]);
  });

  it("asks again about a prompt that got another answer after it was judged", () => {
    const judgments = [judgment("t0", "cA"), judgment("t1", "cA"), judgment("t3", "cA")];
    const answered = (time: string) => {
      const run = comparison({ judgments });
      return {
        ...run,
        results: run.results.map((item) => (item.testId === "t1" ? { ...item, answeredAt: time } : item)),
      };
    };
    const [{ createdAt }] = judgments as [(typeof judgments)[number]];
    const later = new Date(Date.parse(createdAt) + 1).toISOString();
    expect(judgingOf(answered(createdAt))).toMatchObject({ judged: 3, finished: true });
    expect(judgingOf(answered(later))).toMatchObject({ judged: 2, next: "t1", finished: false });
    expect(scoreComparison(answered(later)).judged).toBe(2);
  });

  it("is finished only when nothing more can come in and everything is judged", () => {
    const judgments = [judgment("t0", "cA"), judgment("t1", "cA"), judgment("t3", "cA")];
    expect(judgingOf(comparison({ judgments })).finished).toBe(true);
    expect(judgingOf(comparison({ judgments, status: "running" })).finished).toBe(false);
    expect(judgingOf(withoutAnswers(comparison({ status: "failed" }), "t0:cA", "t1:cA", "t3:cA")).finished).toBe(false);
  });
});

describe("the result", () => {
  it("counts each prompt's latest judgment, the best model first", () => {
    const run = comparison({
      judgments: [judgment("t0", "cB", 1), judgment("t0", "cA", 4), judgment("t1", "cA", 3), judgment("t3", "cB")],
    });
    const [first, second] = scoreComparison(run).models;
    expect(first).toMatchObject({ best: 2, quality: 3.5, latencyMs: 6_000 });
    expect(first?.candidate.candidateId).toBe("cA");
    expect(first?.costUsd).toBeCloseTo(0.06);
    expect(second).toMatchObject({ best: 1, quality: undefined, latencyMs: 4_000 });
    expect(scoreComparison(run)).toMatchObject({ judged: 3, winner: { candidateId: "cA" } });
  });

  it("puts the better rated model first when both did best equally often", () => {
    const rated = (testId: string, winner: string, quality: 1 | 4) => ({
      ...judgment(testId, winner),
      scores: [{ candidateId: winner, quality }],
    });
    const { models, winner } = scoreComparison(
      comparison({ judgments: [rated("t0", "cA", 1), rated("t1", "cB", 4), judgment("t3")] }),
    );
    expect(models.map((model) => model.candidate.blindLabel)).toEqual(["B", "A"]);
    expect(winner).toBeUndefined();
  });

  it("counts what an answer cost even when its prompt can't be judged", () => {
    const judgments = [judgment("t0", "cA"), judgment("t3", "cA")];
    const [first] = scoreComparison(withoutAnswers(comparison({ status: "failed", judgments }), "t1:cB")).models;
    expect(first).toMatchObject({ best: 2, candidate: { candidateId: "cA" } });
    expect(first?.costUsd).toBeCloseTo(0.06);
  });

  it("does not add up a cost when one of the answers has none", () => {
    const run = comparison();
    const results = run.results.map((item) => (item.resultId === "t1:cA" ? { ...item, costUsd: undefined } : item));
    const costs = scoreComparison({ ...run, results }).models.map((model) => [
      model.candidate.blindLabel,
      model.costUsd === undefined,
    ]);
    expect(Object.fromEntries(costs)).toEqual({ A: true, B: false });
  });
});

describe("starting one", () => {
  const read = (change: Partial<ComparisonRequestInput> = {}) =>
    readComparisonRequest({
      packId: "pack-1",
      codes: "TEST-02, TEST-01",
      models: "openai/gpt-5\nanthropic/claude-opus-5",
      tests,
      providerIds: ["openai", "anthropic"],
      executionStyle: "agentic_surface",
      ...change,
    });

  it("names the prompts and models to run", () => {
    expect(read()).toEqual({
      request: {
        packId: "pack-1",
        testIds: ["t1", "t0"],
        candidates: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "anthropic", model: "claude-opus-5" },
        ],
        executionStyle: "agentic_surface",
      },
    });
  });

  it.each([
    [{ codes: " " }, "Enter at least one prompt code."],
    [{ codes: "TEST-01, NOPE" }, "This pack has no prompt with the code NOPE."],
    [{ codes: "NOPE, NADA" }, "This pack has no prompts with the codes NOPE, NADA."],
    [{ codes: "TEST-01, TEST-07" }, "TEST-07 needs something filled in first. Take it out to compare the others."],
    [{ models: "openai/gpt-5" }, "Enter at least two models, one per line, as provider/model."],
    [{ models: "openai/gpt-5\nopenai/gpt-5" }, "Enter at least two models, one per line, as provider/model."],
    [{ models: "openai/gpt-5\nclaude" }, "“claude” is not written as provider/model."],
    [{ models: "openai/gpt-5\nopenrouter/x" }, "There is no provider called openrouter here. Check the spelling."],
    [{ models: Array.from({ length: 11 }, (_, index) => `openai/m${index}`).join("\n") }, "Enter at most ten models."],
  ] as const)("says what to change: %o", (change, problem) => {
    expect(read(change)).toEqual({ problem });
  });

  it("reads a code whatever its capitals, and each prompt once", () => {
    expect(read({ codes: "test-02 TEST-02" })).toMatchObject({ request: { testIds: ["t1"] } });
  });

  it("names every prompt that needs something filled in", () => {
    const another = { ...tests[6]!, testId: "t7", code: "TEST-08" };
    expect(read({ codes: "TEST-07, TEST-08", tests: [...tests, another] })).toEqual({
      problem: "TEST-07, TEST-08 need something filled in first. Take them out to compare the others.",
    });
  });

  it("does not call a provider unknown when the list of providers could not be read", () => {
    expect(read({ providerIds: [] })).toHaveProperty("request");
  });
});
