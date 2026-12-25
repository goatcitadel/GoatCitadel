import { describe, expect, it, vi } from "vitest";
import type { ModelUsageEventRecord } from "@goatcitadel/contracts";
import {
  readGoalReplyUseUsd,
  readGoalUseLeftUsd,
  readTurnUseUsd,
  valueOfModelCall,
  type GoalUseStorage,
} from "./chat-goal-run-use.js";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import { estimateListPriceUsd } from "./llm-pricing.js";
import { estimateSubscriptionReferenceUsd } from "./subscription-reference-pricing.js";

const sonnet = "claude-sonnet-5-6";
const event = (overrides: Partial<ModelUsageEventRecord> = {}) =>
  ({
    effectiveProviderId: "claude-code",
    effectiveModelId: sonnet,
    inputTokens: 10_000,
    outputTokens: 1_000,
    ...overrides,
  }) as ModelUsageEventRecord;

describe("what one model call counts as", () => {
  it("takes the recorded cost first", () => {
    expect(valueOfModelCall(event({ costUsd: 0.4, inputTokens: 1_000_000, outputTokens: 0 }))).toBe(0.4);
  });

  it("values a subscription call at the matching API price", () => {
    const expected = estimateSubscriptionReferenceUsd({
      providerId: "claude-code",
      model: sonnet,
      inputTokens: 10_000,
      outputTokens: 1_000,
      cachedInputTokens: 9_000,
    })!;
    expect(expected).toBeGreaterThan(0);
    expect(valueOfModelCall(event({ cachedInputTokens: 9_000 }))).toBe(expected);
  });

  it("prices a metered call whose cost could not be recorded", () => {
    const expected = estimateListPriceUsd({
      providerId: "anthropic",
      model: sonnet,
      inputTokens: 10_000,
      outputTokens: 1_000,
    })!;
    expect(expected).toBeGreaterThan(0);
    expect(valueOfModelCall(event({ effectiveProviderId: "anthropic" }))).toBe(expected);
  });

  it("uses the model that was asked for when the reported one has no price", () => {
    const dispatched = { effectiveModelId: `${sonnet}-reported-variant`, dispatchedModelId: sonnet };
    expect(valueOfModelCall(event(dispatched))).toBe(valueOfModelCall(event()));
  });

  it.each([
    ["a local model", { effectiveProviderId: "ollama", effectiveModelId: "llama" }],
    ["a model without a price", { effectiveProviderId: "acme", effectiveModelId: "unknown" }],
    ["missing token counts", { inputTokens: undefined, outputTokens: undefined }],
  ])("counts %s as zero", (_name, overrides) => {
    expect(valueOfModelCall(event(overrides))).toBe(0);
  });
});

function storageWith(pages: Record<string, ModelUsageEventRecord[][]>) {
  const list = vi.fn(async (query: { sessionId?: string; turnId?: string; cursor?: string }) => {
    const all = pages[[query.sessionId, query.turnId].filter(Boolean).join("/")] ?? [];
    const index = Number(query.cursor ?? 0);
    return { items: all[index] ?? [], summary: {}, ...(index + 1 < all.length ? { nextCursor: `${index + 1}` } : {}) };
  });
  const storage = {
    modelUsageEvents: { list },
    chatTurnTraces: { getByTurnIds: async () => new Map([["turn-1", { durable: { runId: "run-1" } }]]) },
    chatDelegationRuns: {
      listRecent: async (query: { sessionId: string; parentRunId: string }) =>
        query.sessionId === "chat-1" && query.parentRunId === "run-1" ? [{ runId: "helpers" }] : [],
    },
    chatDelegationSteps: {
      listByRun: async () => [{ childSessionId: "helper-1" }, { childSessionId: "helper-1" }, {}],
    },
  };
  return { list, storage: storage as unknown as GoalUseStorage };
}

describe("what a goal's reply used", () => {
  it("adds up every page of the turn's calls", async () => {
    const { list, storage } = storageWith({
      "chat-1/turn-1": [[event({ costUsd: 0.5 })], [event({ costUsd: 0.25 })]],
      "chat-1/turn-2": [[event({ costUsd: 9 })]],
    });
    expect(await readTurnUseUsd(storage, "chat-1", "turn-1")).toBeCloseTo(0.75);
    expect(list).toHaveBeenCalledTimes(2);
    for (const [query] of list.mock.calls) expect(query).toMatchObject({ sessionId: "chat-1", turnId: "turn-1" });
  });

  it("adds each helper once, valued like the reply itself", async () => {
    const { storage } = storageWith({ "chat-1/turn-1": [[event({ costUsd: 0.5 })]], "helper-1": [[event()]] });
    expect(await readGoalReplyUseUsd(storage, "chat-1", "turn-1")).toBeCloseTo(0.5 + valueOfModelCall(event()));
  });

  it("counts nothing for a turn that has not started", async () => {
    expect(await readGoalReplyUseUsd(storageWith({}).storage, "chat-1", "turn-9")).toBe(0);
  });
});

describe("what is left of a goal's limit", () => {
  const reply = { sessionId: "chat-1", turnId: "turn-1", userMessageId: goalStepMessageId("turn-1") };
  function goalStorage(goal: object | undefined) {
    const { list, storage } = storageWith({ "chat-1/turn-1": [[event({ costUsd: 0.5 })]] });
    const get = vi.fn(async () => goal);
    return {
      list,
      get,
      storage: { ...storage, chatGoalRuns: { get } } as unknown as Parameters<typeof readGoalUseLeftUsd>[0],
    };
  }

  it("takes off what was saved and what this reply used", async () => {
    const t = goalStorage({ costLimitUsd: 3, costUsd: 1, stepTurnId: "turn-1" });
    expect(await readGoalUseLeftUsd(t.storage, reply)).toBeCloseTo(1.5);
  });

  it("takes off what the helpers of this reply used", async () => {
    const { storage } = storageWith({
      "chat-1/turn-1": [[event({ costUsd: 0.5 })]],
      "helper-1": [[event({ costUsd: 3.5 })]],
    });
    const goal = { costLimitUsd: 3, costUsd: 0, stepTurnId: "turn-1" };
    const withGoal = { ...storage, chatGoalRuns: { get: async () => goal } };
    expect(
      await readGoalUseLeftUsd(withGoal as unknown as Parameters<typeof readGoalUseLeftUsd>[0], reply),
    ).toBeCloseTo(-1);
  });

  it.each([
    ["the goal has no limit", { costUsd: 1, stepTurnId: "turn-1" }],
    ["the goal moved on to another reply", { costLimitUsd: 3, costUsd: 1, stepTurnId: "turn-2" }],
    ["the goal is gone", undefined],
  ])("is unlimited when %s", async (_name, goal) => {
    expect(await readGoalUseLeftUsd(goalStorage(goal).storage, reply)).toBeUndefined();
  });

  it("reads nothing for an ordinary message", async () => {
    const t = goalStorage({ costLimitUsd: 3, costUsd: 9, stepTurnId: "turn-1" });
    expect(await readGoalUseLeftUsd(t.storage, { ...reply, userMessageId: "user-1" })).toBeUndefined();
    expect(t.get).not.toHaveBeenCalled();
    expect(t.list).not.toHaveBeenCalled();
  });
});
