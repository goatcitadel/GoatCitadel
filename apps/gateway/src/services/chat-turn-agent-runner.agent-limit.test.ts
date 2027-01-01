import { randomUUID } from "node:crypto";
import type { AgentRunLimits, ChatCompletionRequest, ChatCompletionResponse } from "@goatcitadel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";

const SESSION_ID = "sess-agent-limit";
const CONTENT = "Compare the coast, hills and river notes.";

const turnInput = (run?: AgentRunLimits, overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput =>
  ({
    sessionId: SESSION_ID,
    turnId: randomUUID(),
    userMessageId: "msg-agent-limit",
    content: CONTENT,
    mode: "chat",
    providerId: "glm",
    model: "glm-5",
    webMode: "off",
    memoryMode: "off",
    retrievalMode: "standard",
    thinkingLevel: "standard",
    toolAutonomy: "safe_auto",
    historyMessages: [{ role: "user", content: CONTENT }],
    ...(run ? { policyContext: { agentCeiling: { version: 1, layers: [{ source: "agent:qa@1", run }] } } } : {}),
    ...overrides,
  }) as ChatTurnAgentRunnerInput;

const reply = (message: object) =>
  ({
    model: "glm-5",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }],
  }) as ChatCompletionResponse;

/** The model searches `perReply` times in each reply, for `rounds` replies, and then answers. */
function harness({
  rounds = Infinity,
  perReply = 1,
  readRunUseUsd = async (_: string, __: string) => 0,
  tool = "memory.search",
  args = {},
  requestApproval = undefined as unknown,
} = {}) {
  let round = 0;
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    if (!request.tools?.length) return reply({ content: "Here is what the notes I reached say." });
    round += 1;
    if (round > rounds) return reply({ content: "The coast, hills and river notes agree on the main points." });
    const tool_calls = Array.from({ length: perReply }, (_, index) => ({
      id: `call-${round}-${index}`,
      type: "function",
      function: {
        name: tool.replace(".", "_"),
        arguments: JSON.stringify({ query: `topic ${round} ${index}`, ...args }),
      },
    }));
    return reply({ content: "", tool_calls });
  });
  let invoked = 0;
  const invokeTool = vi.fn(async () => {
    invoked += 1;
    const results = [{ title: `Note ${invoked}`, snippet: `Finding number ${invoked}.` }];
    return { outcome: "executed", policyReason: "allowed", auditEventId: `audit-${invoked}`, result: { results } };
  });
  const runner = new ChatTurnAgentRunner({
    storage: {
      ...(createMockStorage() as object),
      durableRuns: {
        getLatestCheckpointByKind: () => undefined,
        createCheckpoint: (checkpoint: { createdAt: string }) => checkpoint,
      },
      chatDelegationSteps: {
        get: async (stepId: string) => ({ stepId, runId: "run-1", role: "qa", childSessionId: SESSION_ID }),
      },
    } as never,
    listToolCatalog: () =>
      createToolCatalog(["memory.search", "memory.read", ...(tool === "memory.search" ? [] : [tool])]),
    createChatCompletion: createChatCompletion as never,
    invokeTool: invokeTool as never,
    inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
    readRunUseUsd,
    requestChatToolBatchApproval: requestApproval as never,
    persistToolArtifact: async ({ content }) => ({
      artifactId: randomUUID(),
      storageRelPath: "tool-artifacts/x.json",
      byteLength: content.length,
    }),
  });
  return { runner, createChatCompletion, invokeTool };
}

afterEach(() => vi.useRealTimers());

describe("the limits of one run of an agent", () => {
  const worker = { parentDelegationStepId: "step-1" };
  const quick = { webMode: "quick" as const };

  // A worker has few rounds as it is, so its limits here end it before those do.
  it.each([
    ["a reply", 2, {}],
    ["a worker", 1, worker],
    ["a quick reply", 1, quick],
  ])("ends %s at the tool-call limit, with an answer from the work so far", async (_name, toolCalls, overrides) => {
    const { runner, invokeTool, createChatCompletion } = harness();
    const result = await runner.run(turnInput({ toolCalls }, overrides));
    expect(invokeTool).toHaveBeenCalledTimes(toolCalls);
    expect(createChatCompletion.mock.calls.at(-1)![0].tools ?? []).toEqual([]);
    expect(result.assistantContent).toContain("Here is what the notes I reached say.");
    expect(result.turnTrace).toMatchObject({
      status: "partial",
      failure: {
        failureClass: "tool_run_budget_exceeded",
        replyStop: "agent_limit",
        message: expect.stringContaining(`limit set for its agent (${toolCalls} tool call`),
      },
    });
  });

  it("starts no more calls of one reply than the limit leaves", async () => {
    const { runner, invokeTool } = harness({ perReply: 5 });
    const result = await runner.run(turnInput({ toolCalls: 3 }));
    expect(invokeTool).toHaveBeenCalledTimes(3);
    expect(result.turnTrace.failure?.replyStop).toBe("agent_limit");
  });

  it.each([
    [1, 1, 0],
    [2, 1, 1],
    [3, 3, 1],
    [4, 3, 2],
  ])(
    "counts a search that asks two providers as two calls: %i allowed, %i at once",
    async (toolCalls, perReply, runs) => {
      const args = { backend: "official", mode: "research" };
      const { runner, invokeTool } = harness({ perReply, tool: "browser.search", args });
      const result = await runner.run(turnInput({ toolCalls }, { webMode: "auto" }));
      expect(invokeTool).toHaveBeenCalledTimes(runs);
      expect(result.turnTrace.failure?.replyStop).toBe("agent_limit");
    },
  );

  it("holds the lowest of the agent's own limit and the one it was started under", async () => {
    const { runner, invokeTool } = harness();
    const layers = [
      { source: "agent:lead@1", run: { toolCalls: 1 } },
      { source: "agent:qa@1", run: { toolCalls: 9 } },
    ];
    await runner.run(turnInput(undefined, { policyContext: { agentCeiling: { version: 1, layers } } as never }));
    expect(invokeTool).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a reply", 0.6, 2, {}],
    ["a worker", 0.45, 1, worker],
  ])("ends %s at the cost limit, with an earlier try included", async (_name, costUsd, calls, overrides) => {
    const input = turnInput({ costUsd }, { ...overrides, reflectsOnTurnId: "first" });
    // Each request to the model costs $0.10, after $0.31 for the first try.
    const readRunUseUsd = async (_session: string, turnId: string): Promise<number> =>
      turnId === "first" ? 0.31 : 0.1 * createChatCompletion.mock.calls.length;
    const { runner, invokeTool, createChatCompletion } = harness({ readRunUseUsd });
    const result = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(calls);
    expect(result.turnTrace.failure).toMatchObject({ replyStop: "agent_limit" });
    // The daily limit's own class would offer to raise the daily limit.
    expect(result.turnTrace.failure?.failureClass).not.toBe("budget_exceeded");
    expect(result.turnTrace.failure?.message).toContain(`($${costUsd})`);
  });

  it("doesn't try again when the first try used the whole cost limit", async () => {
    const { runner, invokeTool, createChatCompletion } = harness({ readRunUseUsd: async () => 0.3 });
    const again = await runner.run(turnInput({ costUsd: 0.5 }, { reflectsOnTurnId: "first" }));
    expect(again.turnTrace).toMatchObject({ status: "partial", failure: { replyStop: "agent_limit" } });
    expect(createChatCompletion).not.toHaveBeenCalled();
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it.each([
    [0.5, 0],
    [5, 1],
  ])("looks up nothing for a quick web retry past the cost limit: $%d allowed", async (costUsd, searches) => {
    const { runner, invokeTool } = harness({ rounds: 0, tool: "browser.search", readRunUseUsd: async () => 0.3 });
    const again = { ...quick, normalizationProfile: "quick_web" as const, reflectsOnTurnId: "first" };
    const result = await runner.run(turnInput({ costUsd }, again));
    expect(invokeTool).toHaveBeenCalledTimes(searches);
    expect(result.turnTrace.failure?.replyStop).toBe(searches ? undefined : "agent_limit");
  });

  it.each([1, 3])("starts none of %i first calls once the time or cost limit is reached", async (perReply) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const limits of [{ minutes: 1 }, { costUsd: 0.5 }]) {
      const readRunUseUsd = async (): Promise<number> => 0.6 * createChatCompletion.mock.calls.length;
      const { runner, invokeTool, createChatCompletion } = harness({ perReply, readRunUseUsd });
      const answer = createChatCompletion.getMockImplementation()!;
      createChatCompletion.mockImplementation(async (request) => {
        vi.setSystemTime(Date.now() + 70_000);
        return await answer(request);
      });
      const result = await runner.run(turnInput(limits));
      expect(invokeTool).not.toHaveBeenCalled();
      expect(result.turnTrace).toMatchObject({ status: "partial", failure: { replyStop: "agent_limit" } });
      expect(result.assistantContent.trim()).not.toBe("");
    }
  });

  it("asks the model no more once replies that ran no tool used up the time or cost limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const limits of [{ minutes: 1 }, { costUsd: 0.5 }]) {
      const readRunUseUsd = async (): Promise<number> => 0.6 * createChatCompletion.mock.calls.length;
      const { runner, invokeTool, createChatCompletion } = harness({ readRunUseUsd });
      createChatCompletion.mockImplementation(async (request) => {
        vi.setSystemTime(Date.now() + 70_000);
        if (!request.tools?.length) return reply({ content: "Nothing was looked up." });
        const call = { id: randomUUID(), type: "function", function: { name: "no_such_tool", arguments: "{}" } };
        return reply({ content: "", tool_calls: [call] });
      });
      const result = await runner.run(turnInput(limits));
      expect(createChatCompletion.mock.calls.filter(([request]) => request.tools?.length)).toHaveLength(1);
      expect(invokeTool).not.toHaveBeenCalled();
      expect(result.turnTrace.failure?.replyStop).toBe("agent_limit");
    }
  });

  it("asks for no combined approval once the first reply used up the time or cost limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const durable = { canonicalDurableRunId: "durable-1", workspaceId: "default" };
    const runs: Array<[AgentRunLimits, number]> = [
      [{ minutes: 1 }, 0],
      [{ costUsd: 0.5 }, 0],
      [{ minutes: 9, costUsd: 5 }, 1],
    ];
    for (const [limits, approvals] of runs) {
      const requestApproval = vi.fn(async (request: { args: unknown }) => ({
        approvalId: "plan",
        status: "pending",
        payload: request.args,
      }));
      const { runner, invokeTool, createChatCompletion } = harness({
        perReply: 2,
        requestApproval,
        readRunUseUsd: async (): Promise<number> => 0.6 * createChatCompletion.mock.calls.length,
      });
      const answer = createChatCompletion.getMockImplementation()!;
      createChatCompletion.mockImplementation(async (request) => {
        vi.setSystemTime(Date.now() + 70_000);
        return await answer(request);
      });
      const result = await runner.run(turnInput(limits, durable));
      expect(requestApproval).toHaveBeenCalledTimes(approvals);
      expect(Boolean(result.requiresApproval)).toBe(approvals === 1);
      expect(invokeTool).not.toHaveBeenCalled();
      if (!approvals) expect(result.turnTrace.failure?.replyStop).toBe("agent_limit");
    }
  });

  it("ends the run at the time limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runner, invokeTool } = harness();
    invokeTool.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 40_000);
      const results = [{ title: `Note ${Date.now()}`, snippet: `Finding ${Date.now()}.` }];
      return { outcome: "executed", policyReason: "allowed", auditEventId: "audit", result: { results } };
    });
    const result = await runner.run(turnInput({ minutes: 1 }));
    expect(invokeTool).toHaveBeenCalledTimes(2);
    expect(result.turnTrace.failure?.message).toContain("(1 minute)");
  });

  it("changes nothing below the limits, or without any", async () => {
    const readRunUseUsd = vi.fn(async () => 0.1);
    for (const limits of [undefined, { toolCalls: 100, minutes: 100, costUsd: 5 }]) {
      const { runner, invokeTool } = harness({ rounds: 6, readRunUseUsd });
      const result = await runner.run(turnInput(limits));
      expect(invokeTool).toHaveBeenCalledTimes(6);
      expect(result.turnTrace.status).toBe("completed");
      if (!limits) expect(readRunUseUsd).not.toHaveBeenCalled();
    }
  });
});
