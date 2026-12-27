import { describe, expect, it, vi } from "vitest";
import {
  PolicyViolationError,
  type AssemblyParticipantModel,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ModelUsageAttributionContext,
  type ModelUsageEventRecord,
  type ReviewFindingInput,
  type ReviewModelReceipt,
} from "@goatcitadel/contracts";
import { ModelUsageSettlementError } from "@goatcitadel/gateway-core";
import { estimateTokensFromText } from "@goatcitadel/memory-core";
import { collectReviewMaterial, type ReviewMaterial } from "./code-review-material.js";
import { sizeReviewModel, type ReviewModelHost } from "./code-review-model-call.js";
import { runCodeReview } from "./code-review-run.js";
import { DailySpendingLimitError } from "./daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";
import type { ChangeReading } from "./project-changes.js";

const opus: AssemblyParticipantModel = { participantId: "1", providerId: "anthropic", model: "claude-opus-5-5" };
const other: AssemblyParticipantModel = { participantId: "2", providerId: "acme", model: "unpriced" };
const third: AssemblyParticipantModel = { participantId: "3", providerId: "ollama", model: "local" };

type Reply = object | string | Error;

async function readChanges(lines = 3): Promise<ReviewMaterial> {
  async function* readings(): AsyncGenerator<ChangeReading> {
    const added = Array.from({ length: lines }, (_, index) => `+const value${index} = ${index};\n`).join("");
    const patch = `@@ -0,0 +1,${lines} @@\n${added}`;
    yield { file: { path: "a.ts", repoPath: "a.ts", untracked: true }, patch, deleted: false };
  }
  return await collectReviewMaterial(readings(), "a".repeat(40), 1_000_000);
}

function finding(title: string, extra: Record<string, unknown> = {}) {
  return { severity: "p1", title, problem: `${title}.`, file: "a.ts", startLine: 1, confidence: 75, ...extra };
}

interface HostOptions {
  costs?: number[];
  /** What the tries of each call are saved as. */
  tries?: Array<Array<Partial<ModelUsageEventRecord>>>;
  response?: Partial<ChatCompletionResponse>;
  /** How long each call takes, on a fake clock. */
  minutes?: number;
}

/** A host whose models answer from a list, in the order they are asked. */
function createHost(replies: Reply[], options: HostOptions = {}) {
  const requests: Array<{ request: ChatCompletionRequest; attribution: ModelUsageAttributionContext }> = [];
  const events: ModelUsageEventRecord[] = [];
  const host: ReviewModelHost = {
    createChatCompletion: async (request, attribution) => {
      const reply = replies[requests.length] ?? { findings: [] };
      const costUsd = options.costs?.[requests.length];
      requests.push({ request, attribution });
      if (costUsd !== undefined) events.push({ costUsd } as ModelUsageEventRecord);
      for (const saved of options.tries?.[requests.length - 1] ?? []) {
        events.push({ agentId: attribution.agentId, ...saved } as ModelUsageEventRecord);
      }
      if (options.minutes) vi.advanceTimersByTime(options.minutes * 60_000);
      if (reply instanceof Error) throw reply;
      const content = typeof reply === "string" ? reply : JSON.stringify(reply);
      return {
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        ...options.response,
      };
    },
    llm: {
      getModelContextWindow: (_providerId, model) => ({ [opus.model]: 1_000_000, [third.model]: 32_000 })[model],
      getModelOutputTokenLimit: (_providerId, model) => ({ [opus.model]: 128_000, [third.model]: 32_000 })[model],
      getModelTokenMultiplier: (_providerId, model) => (model === opus.model ? 1.3 : 1),
      getDispatchReasoningEfforts: (_providerId, model) => (model === opus.model ? ["low", "high"] : ["none"]),
    },
    storage: {
      modelUsageEvents: {
        list: async (query: { assemblyRunId?: string }) => {
          expect(query.assemblyRunId).toBe("run-1");
          return { items: events, summary: {} };
        },
      },
    } as unknown as ReviewModelHost["storage"],
  };
  return { host, requests };
}

function createRecorder() {
  const added: Array<ReviewFindingInput & { id: string }> = [];
  const rejected: unknown[] = [];
  const progress: ReviewModelReceipt[][] = [];
  return {
    added,
    rejected,
    progress,
    recorder: {
      progress: async (receipts: ReviewModelReceipt[]) => void progress.push(receipts),
      add: async (findings: readonly ReviewFindingInput[]) =>
        findings.map((item) => {
          const id = `finding-${added.length + 1}`;
          added.push({ ...item, id });
          return id;
        }),
      reject: async (id: string, by: unknown) => void rejected.push([id, by]),
    },
  };
}

async function review(
  replies: Reply[],
  {
    participants = [opus, other],
    signal = new AbortController().signal,
    costLimitUsd,
    material,
    ...options
  }: {
    participants?: AssemblyParticipantModel[];
    signal?: AbortSignal;
    costLimitUsd?: number;
    material?: ReviewMaterial;
  } & HostOptions = {},
) {
  const { host, requests } = createHost(replies, options);
  const record = createRecorder();
  const outcome = await runCodeReview(
    host,
    {
      assemblyRunId: "run-1",
      workspaceId: "shop",
      participants,
      material: material ?? (await readChanges()),
      costLimitUsd,
      signal,
    },
    record.recorder,
  );
  return { ...record, outcome, requests, receipts: record.progress.at(-1)! };
}

const sent = (call: { request: ChatCompletionRequest } | undefined) =>
  call!.request.messages.map(({ content }) => String(content)).join("\n");

describe("a review with several models", () => {
  it("has the first read the changes and the next check what it found", async () => {
    const { outcome, added, rejected, progress, receipts, requests } = await review([
      { findings: [finding("Sent twice"), finding("Never closed")] },
      {
        checks: [
          { id: "F1", verdict: "confirmed", reason: "Yes." },
          { id: "F2", verdict: "rejected", reason: "Closed below." },
        ],
        findings: [finding("Sent twice"), finding("Wrong price")],
      },
    ]);

    expect(outcome).toEqual({});
    expect(added.map(({ id, title }) => [id, title])).toEqual([
      ["finding-1", "Sent twice"],
      ["finding-2", "Never closed"],
      ["finding-3", "Wrong price"],
    ]);
    expect(rejected).toEqual([["finding-2", { providerId: "acme", model: "unpriced", reason: "Closed below." }]]);
    expect(progress.map((step) => step.map((receipt) => receipt.progress))).toEqual([
      ["working", "waiting"],
      ["done", "waiting"],
      ["done", "working"],
      ["done", "done"],
    ]);
    expect(receipts).toEqual([
      { role: "reads", providerId: "anthropic", model: "claude-opus-5-5", runId: "run-1", progress: "done" },
      { role: "checks", providerId: "acme", model: "unpriced", runId: "run-1", progress: "done" },
    ]);
    expect(sent(requests[0])).not.toContain('"F1"');
    expect(sent(requests[1])).toContain('"id":"F1"');
    for (const call of requests) expect(sent(call)).toContain("const value0 = 0;");
  });

  it("gives a third model what the others left standing, and nothing that was rejected", async () => {
    const { requests, rejected } = await review(
      [
        { findings: [finding("One"), finding("Two")] },
        {
          checks: [
            { id: "F1", verdict: "rejected", reason: "" },
            { id: "F2", verdict: "unsure" },
          ],
          findings: [finding("Three")],
        },
        { checks: [{ id: "F2", verdict: "rejected", reason: "Not so." }], findings: [] },
      ],
      { participants: [opus, other, third] },
    );
    const listed = JSON.parse(/<findings-\w+>\n(.*)\n/u.exec(sent(requests[2]))![1]!) as Array<{
      id: string;
      title: string;
    }>;

    expect(listed.map(({ id, title }) => [id, title])).toEqual([
      ["F2", "Two"],
      ["F3", "Three"],
    ]);
    expect(rejected).toEqual([
      ["finding-1", { providerId: "acme", model: "unpriced" }],
      ["finding-2", { providerId: "ollama", model: "local", reason: "Not so." }],
    ]);
  });

  it("says when a model skipped some of the findings", async () => {
    const { receipts } = await review([{ findings: [finding("One")] }, { checks: [], findings: [] }]);

    expect(receipts[1]).toMatchObject({ progress: "done", detail: "It skipped some of the findings it had to check." });
  });

  it.each([
    [["text"], "One of its findings was in a form that GoatCitadel couldn't read."],
    [["text", {}], "2 of its findings were in a form that GoatCitadel couldn't read."],
  ])("says when some of a model's findings can't be read", async (unreadable, detail) => {
    const { receipts, added } = await review([{ findings: [finding("One"), ...unreadable] }]);

    expect(added).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ progress: "done", detail });
  });

  it("names the model that answered when a hook sent the call to another one", async () => {
    const { receipts } = await review([{ findings: [] }], {
      participants: [opus],
      response: { routing: { primaryProviderId: "acme", primaryModel: "unpriced", effectiveModel: "unpriced-0912" } },
    });

    expect(receipts).toMatchObject([{ providerId: "acme", model: "unpriced" }]);
  });
});

describe("what a model call may do", () => {
  it("has no tools and no memory, and belongs to the project's workspace and this review", async () => {
    const { requests } = await review([]);
    const [first, second] = requests;

    for (const { request } of requests) {
      expect(request).toMatchObject({ stream: false, memory: { enabled: false, mode: "off", workspace: "shop" } });
      expect(request.tools).toBeUndefined();
      expect(request.max_tokens).toBeGreaterThan(0);
      expect(request.timeoutMs).toBe(30 * 60_000);
    }
    expect(first!.request).toMatchObject({ providerId: "anthropic", model: "claude-opus-5-5" });
    expect(first!.attribution).toMatchObject({
      callKind: "assembly_participant",
      workspaceId: "shop",
      assemblyRunId: "run-1",
      parentOperationId: "assembly:run-1",
      assemblyStage: "S1_submit",
    });
    expect(second!.attribution.assemblyStage).toBe("S2_blind_review");
    expect(second!.attribution.operationId).not.toBe(first!.attribution.operationId);
  });

  it("thinks hard where the model can", async () => {
    const { requests } = await review([]);

    expect(requests.map(({ request }) => request.reasoning)).toEqual([{ effort: "high" }, undefined]);
  });
});

describe("a model that can't do its part", () => {
  const rejectedBy = (cause: Error) => new LlmDispatchGuardRejectedError(cause);
  const ward = (reason: string) => rejectedBy(new PolicyViolationError({ message: "raw", details: { reason } }));

  it.each<[string, Reply, RegExp]>([
    [
      "the daily limit",
      rejectedBy(new DailySpendingLimitError("Today's limit is reached.")),
      /^Today's limit is reached\.$/u,
    ],
    ["a Ward", ward("citadel_ward_deny"), /Ward/u],
    ["a Ward for local models", ward("citadel_ward_route_local_unavailable"), /Ward.*local/u],
    ["sign-in", new Error("chat/completions failed (401): bad key raw"), /sign in/u],
    ["the account", new Error("chat/completions failed (402): no credit raw"), /account/u],
    ["how often it is asked", new Error("chat/completions failed (429): raw"), /how often/u],
    ["the length of the changes", new Error("prompt is too long raw"), /longer than/u],
    ["a dropped connection", new Error("fetch failed raw"), /didn't answer/u],
    ["anything else", new Error("raw provider text"), /failed/u],
    ["an answer in another form", "I like this change.", /couldn't read/u],
    ["an empty answer", "", /couldn't read/u],
  ])("fails the review over %s, in plain words", async (_case, reply, expected) => {
    const { outcome, receipts, requests, added } = await review([reply]);

    expect(outcome.error).toMatch(expected);
    expect(outcome.error).not.toMatch(/raw|\(4\d\d\)/u);
    expect(receipts).toMatchObject([{ progress: "failed", detail: outcome.error }, { progress: "waiting" }]);
    expect(requests).toHaveLength(1);
    expect(added).toEqual([]);
  });

  it.each([
    [30, /^The model didn't answer within 30 minutes\./u],
    [2, /^The model provider didn't answer\./u],
  ])("names the 30 minutes only when a call used them up (%i)", async (minutes, expected) => {
    vi.useFakeTimers();
    try {
      const { outcome } = await review([new Error("Chat completion timed out after 1800000ms.")], { minutes });

      expect(outcome.error).toMatch(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the provider's own words in GoatCitadel's log", async () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await review([new Error("raw provider text")]);

      const logged = write.mock.calls.map(([line]) => String(line)).join("");
      expect(logged).toContain("raw provider text");
      expect(logged).toContain(opus.model);
    } finally {
      write.mockRestore();
    }
  });

  it("never takes an answer that was cut off for a finished one", async () => {
    const choices = [
      { index: 0, message: { role: "assistant" as const, content: '{"findings":[]}' }, finish_reason: "length" },
    ];
    const { outcome } = await review([], { response: { choices } });

    expect(outcome.error).toMatch(/before its answer was complete/u);
  });

  it("leaves the review standing when it only had to check", async () => {
    const { outcome, receipts, added, requests } = await review(
      [
        { findings: [finding("One")] },
        new Error("fetch failed"),
        { checks: [{ id: "F1", verdict: "confirmed" }], findings: [] },
      ],
      { participants: [opus, other, third] },
    );

    expect(outcome).toEqual({});
    expect(added).toHaveLength(1);
    expect(requests).toHaveLength(3);
    expect(receipts.map(({ progress }) => progress)).toEqual(["done", "failed", "done"]);
    expect(receipts[1]!.detail).toMatch(/didn't answer/u);
  });

  it("ends the review when what a call cost could not be recorded", async () => {
    const { outcome, added, requests } = await review(
      [{ findings: [finding("One")] }, new ModelUsageSettlementError("event-1", "succeeded", new Error("disk full"))],
      { participants: [opus, other, third] },
    );

    expect(outcome.error).toMatch(/record what .* cost/u);
    expect(added).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  it.each([
    ["answers all the same", { findings: [] }],
    ["breaks off", new Error("This operation was aborted")],
  ])("stops where it is when the review is stopped and the model %s", async (_case, reply) => {
    const controller = new AbortController();
    const { host, requests } = createHost([{ findings: [finding("One")] }, reply]);
    const { recorder, added } = createRecorder();
    const complete = vi.fn(async (...args: Parameters<ReviewModelHost["createChatCompletion"]>) => {
      if (requests.length === 1) controller.abort(new Error("stopped"));
      return await host.createChatCompletion(...args);
    });
    const run = runCodeReview(
      { ...host, createChatCompletion: complete },
      {
        assemblyRunId: "run-1",
        workspaceId: "shop",
        participants: [opus, other],
        material: await readChanges(),
        signal: controller.signal,
      },
      recorder,
    );

    await expect(run).rejects.toThrow("stopped");
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[0]![0].signal).toBe(controller.signal);
    expect(added).toHaveLength(1);
  });
});

describe("a spending limit", () => {
  it("is absent unless the person sets one", async () => {
    const { requests } = await review([], { costs: [900] });

    expect(requests.map(({ request }) => request.max_tokens)).toEqual([128_000, 16_000]);
  });

  it("shortens the longest answer to what is left", async () => {
    // Claude Opus 5.5 costs $20 for a million output tokens; these small changes cost next to nothing to read.
    const { requests } = await review([], { participants: [opus], costLimitUsd: 1 });

    expect(requests[0]!.request.max_tokens).toBeGreaterThan(45_000);
    expect(requests[0]!.request.max_tokens).toBeLessThan(50_000);
  });

  it("sets aside what reading the changes costs", async () => {
    const material = await readChanges(20_000);
    const { requests } = await review([], { participants: [opus], costLimitUsd: 2, material });
    const inputUsd = (estimateTokensFromText(sent(requests[0])) * 1.3 * 4) / 1_000_000;
    const outputUsd = (requests[0]!.request.max_tokens! * 20) / 1_000_000;

    expect(inputUsd).toBeGreaterThan(0.3);
    expect(inputUsd + outputUsd).toBeLessThanOrEqual(2);
    expect(inputUsd * 1.25 + outputUsd).toBeCloseTo(2, 2);
  });

  it("refuses a call that can't pay for reading the changes and an answer", async () => {
    const { outcome, requests } = await review([], { costLimitUsd: 0.05 });

    expect(outcome.error).toMatch(/spending limit/u);
    expect(requests).toHaveLength(0);
  });

  it("counts what the models before it used", async () => {
    const { outcome, receipts, requests } = await review([{ findings: [finding("One")] }], {
      participants: [other, opus],
      costLimitUsd: 2,
      costs: [1.95],
    });

    expect(outcome).toEqual({});
    expect(requests).toHaveLength(1);
    expect(receipts[1]).toMatchObject({ progress: "failed", detail: expect.stringMatching(/spending limit/u) });
  });

  it("lets a model without a price go on until the limit is used up", async () => {
    const before = await review([], { participants: [opus, other], costLimitUsd: 2, costs: [1.99] });
    const after = await review([], { participants: [opus, other], costLimitUsd: 2, costs: [2] });

    expect(before.requests).toHaveLength(2);
    expect(after.requests).toHaveLength(1);
  });

  describe("after a call that ended without saying what it used", () => {
    // Claude Opus 5.5 can write 128,000 tokens, which cost $2.56.
    const participants = ["1", "2", "3"].map((participantId) => ({ ...opus, participantId }));
    const lost = { terminalOutcome: "failed_before_usage", errorCode: "typeerror" } as const;
    const reviewWith = async (costLimitUsd: number, second: Array<Partial<ModelUsageEventRecord>>) =>
      await review([{ findings: [] }, new Error("fetch failed")], {
        participants,
        costLimitUsd,
        tries: [[{ costUsd: 0.4 }], second],
      });

    it("counts the most it can have cost, and says so", async () => {
      const { outcome, receipts, requests } = await reviewWith(2, [lost]);

      expect(outcome).toEqual({});
      expect(requests).toHaveLength(2);
      expect(receipts[2]).toMatchObject({
        progress: "failed",
        detail: expect.stringMatching(/without saying what it used/u),
      });
    });

    it("asks the next model when the limit covers that too", async () => {
      const { requests } = await reviewWith(20, [lost]);

      expect(requests).toHaveLength(3);
    });

    it("counts each of its tries", async () => {
      const { requests } = await reviewWith(6.5, [lost, lost]);

      expect(requests[2]!.request.max_tokens).toBeGreaterThan(40_000);
      expect(requests[2]!.request.max_tokens).toBeLessThan(50_000);
    });

    it("treats an answer without a count of tokens the same way", async () => {
      const { requests } = await reviewWith(2, [{ terminalOutcome: "succeeded" }]);

      expect(requests).toHaveLength(2);
    });

    it.each(["provider_http_401", "provider_http_402", "provider_http_429"])(
      "counts nothing when the provider turned it away (%s)",
      async (errorCode) => {
        const { requests } = await reviewWith(2, [{ ...lost, errorCode }]);

        expect(requests).toHaveLength(3);
        expect(requests[2]!.request.max_tokens).toBe(requests[1]!.request.max_tokens);
      },
    );
  });
});

describe("how much a model can read", () => {
  const { host } = createHost([]);
  const sizeOf = (participant: AssemblyParticipantModel) => sizeReviewModel(host.llm, participant);

  it("leaves room for the answer, and for what an estimate misses", () => {
    expect(sizeOf(opus)).toMatchObject({ outputTokens: 128_000 });
    expect(sizeOf(opus).materialTokens).toBe(Math.floor((872_000 * 0.6) / 1.3));
    expect(sizeOf(third)).toMatchObject({ outputTokens: 8_000, materialTokens: 14_400 });
  });

  it("is a safe guess for a model whose limits aren't known", () => {
    expect(sizeOf(other)).toMatchObject({ outputTokens: 16_000, materialTokens: 67_200 });
  });
});
