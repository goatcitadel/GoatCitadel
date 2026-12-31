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
function harness({ rounds = Infinity, perReply = 1, readRunUseUsd = async (_: string, __: string) => 0 } = {}) {
  let round = 0;
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    if (!request.tools?.length) return reply({ content: "Here is what the notes I reached say." });
    round += 1;
    if (round > rounds) return reply({ content: "The coast, hills and river notes agree on the main points." });
    const tool_calls = Array.from({ length: perReply }, (_, index) => ({
      id: `call-${round}-${index}`,
      type: "function",
      function: { name: "memory_search", arguments: JSON.stringify({ query: `topic ${round} ${index}` }) },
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
    listToolCatalog: () => createToolCatalog(["memory.search", "memory.read"]),
    createChatCompletion: createChatCompletion as never,
    invokeTool: invokeTool as never,
    inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
    readRunUseUsd,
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
  const quick = { speedMode: "quick" } as Partial<ChatTurnAgentRunnerInput>;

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
    ["a reply", 0.5, 2, {}],
    ["a worker", 0.35, 1, worker],
  ])("ends %s at the cost limit, with an earlier try included", async (_name, costUsd, calls, overrides) => {
    const spent: Record<string, number> = { first: 0.3 };
    const input = turnInput({ costUsd }, { ...overrides, reflectsOnTurnId: "first" });
    const readRunUseUsd = vi.fn(async (_session: string, turnId: string) => {
      if (turnId === input.turnId) spent[turnId] = (spent[turnId] ?? 0) + 0.1;
      return spent[turnId]!;
    });
    const { runner, invokeTool } = harness({ readRunUseUsd });
    const result = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(calls);
    expect(result.turnTrace.failure).toMatchObject({ replyStop: "agent_limit" });
    // The daily limit's own class would offer to raise the daily limit.
    expect(result.turnTrace.failure?.failureClass).not.toBe("budget_exceeded");
    expect(result.turnTrace.failure?.message).toContain(`($${costUsd})`);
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
