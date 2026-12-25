import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest, ChatCompletionResponse, ToolInvokeResult } from "@goatcitadel/contracts";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";

const CONTENT = "Compare my saved notes about the coast, the hills and the river, then summarise them.";
const SESSION_ID = "sess-goal-limit";

const turnInput = (overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput => ({
  sessionId: SESSION_ID,
  turnId: randomUUID(),
  userMessageId: "msg-goal-limit",
  content: CONTENT,
  mode: "chat",
  providerId: "glm",
  model: "glm-5",
  webMode: "auto",
  memoryMode: "off",
  retrievalMode: "standard",
  thinkingLevel: "standard",
  toolAutonomy: "safe_auto",
  historyMessages: [{ role: "user", content: CONTENT }],
  ...overrides,
});

const reply = (message: object): ChatCompletionResponse =>
  ({
    model: "glm-5",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }],
  }) as ChatCompletionResponse;

/** `searches` new results, then the answer. A request without tools is the closing answer. */
function harness(searches: number, readGoalUseLeftUsd?: () => Promise<number | undefined>, extra = "") {
  let calls = 0;
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    if ((request.tools?.length ?? 0) === 0) return reply({ content: "Here is what the notes I reached say." });
    calls += 1;
    if (calls > searches) return reply({ content: "The coast, hills and river notes agree on the main points." });
    const call = { name: "memory_search", arguments: JSON.stringify({ query: `topic ${calls}` }) };
    return reply({ content: "", tool_calls: [{ id: `call-${calls}`, type: "function", function: call }] });
  });
  let invoked = 0;
  const invokeTool = vi.fn(async (): Promise<ToolInvokeResult> => {
    invoked += 1;
    const results = [{ title: `Note ${invoked}`, snippet: `Finding number ${invoked}.${extra}` }];
    return { outcome: "executed", policyReason: "allowed", auditEventId: `audit-${invoked}`, result: { results } };
  });
  const storage = createMockStorage();
  const runner = new ChatTurnAgentRunner({
    storage: {
      ...(storage as object),
      durableRuns: {
        getLatestCheckpointByKind: () => undefined,
        createCheckpoint: (checkpoint: { createdAt: string }) => checkpoint,
      },
      chatDelegationSteps: {
        get: async (stepId: string) => ({ stepId, runId: "run-1", role: "Researcher", childSessionId: SESSION_ID }),
      },
    } as never,
    listToolCatalog: () => createToolCatalog(["memory.search", "memory.read"]),
    createChatCompletion: createChatCompletion as never,
    invokeTool,
    inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
    persistToolArtifact: async ({ content }) => ({
      artifactId: randomUUID(),
      storageRelPath: "tool-artifacts/x.json",
      byteLength: content.length,
    }),
    ...(readGoalUseLeftUsd ? { readGoalUseLeftUsd } : {}),
  });
  const withTools = () => createChatCompletion.mock.calls.filter(([request]) => (request.tools?.length ?? 0) > 0);
  return { runner, storage, createChatCompletion, invokeTool, withTools };
}

describe("a goal's own limit inside a reply", () => {
  it("stops gathering once the limit is used, and answers from the work so far", async () => {
    const left = [1, 0.5, -0.1];
    const readLeft = vi.fn(async () => left.shift());
    const { runner, invokeTool, createChatCompletion } = harness(Infinity, readLeft);
    const input = turnInput();
    const result = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(3);
    expect(createChatCompletion).toHaveBeenCalledTimes(4);
    expect(createChatCompletion.mock.calls.at(-1)![0].tools ?? []).toEqual([]);
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "budget_exceeded",
      recommendedAction: "continue_from_partial",
      message: "This goal used up the limit you set before the work was finished.",
    });
    expect(result.assistantContent).toContain("Here is what the notes I reached say.");
    expect(readLeft).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION_ID, turnId: input.turnId, userMessageId: "msg-goal-limit" }),
    );
  });

  it("changes nothing for a reply without a goal limit", async () => {
    const plain = harness(20);
    const unlimited = harness(20, async () => undefined);
    for (const { runner, invokeTool } of [plain, unlimited]) {
      const result = await runner.run(turnInput());
      expect(invokeTool).toHaveBeenCalledTimes(20);
      expect(result.turnTrace.status).toBe("completed");
    }
    expect(unlimited.createChatCompletion).toHaveBeenCalledTimes(plain.createChatCompletion.mock.calls.length);
  });

  it("asks for no more tools when a reply goes on after an approval with nothing left", async () => {
    const { runner, storage, withTools } = harness(Infinity, async () => 0);
    const input = turnInput();
    const at = new Date().toISOString();
    storage.chatToolRuns.create({
      toolRunId: "earlier",
      turnId: input.turnId,
      sessionId: SESSION_ID,
      toolName: "memory.search",
      status: "executed",
      args: { query: "coast" },
      result: { results: [{ title: "Note", snippet: "The coast is windy." }] },
      startedAt: at,
      finishedAt: at,
    });
    const result = await runner.run(input);
    expect(withTools()).toHaveLength(0);
    expect(result.turnTrace.failure).toMatchObject({ failureClass: "budget_exceeded" });
  });

  it("also stops a turn that has no totals of its own", async () => {
    const { runner, invokeTool } = harness(Infinity, async () => 0);
    const result = await runner.run(turnInput({ parentDelegationStepId: "step-1" }));
    expect(invokeTool).toHaveBeenCalledOnce();
    expect(result.turnTrace.failure).toMatchObject({ failureClass: "budget_exceeded" });
  });

  it("fails instead of going on without a limit when what is left can't be read", async () => {
    const { runner, invokeTool } = harness(Infinity, async () => {
      throw new Error("usage could not be read");
    });
    const result = await runner.run(turnInput()).then(
      ({ turnTrace }) => `${turnTrace.status} ${turnTrace.failure?.message}`,
      (error: Error) => `failed ${error.message}`,
    );
    expect(result).toContain("failed");
    expect(invokeTool).toHaveBeenCalledOnce();
  });

  it("keeps a comparable key for long results in a goal's reply only", async () => {
    const run = async (goal: boolean) => {
      const { runner, storage } = harness(1, undefined, "x".repeat(20_000));
      const input = turnInput();
      await runner.run(goal ? { ...input, userMessageId: goalStepMessageId(input.turnId) } : input);
      return storage.chatToolRuns.listByTurn(input.turnId)[0]?.result;
    };
    expect(await run(true)).toMatchObject({ storedAsArtifact: true, goalComparisonKey: expect.any(String) });
    expect(await run(false)).toMatchObject({ storedAsArtifact: true });
    expect(await run(false)).not.toHaveProperty("goalComparisonKey");
  });

  it("leaves local coding replies alone", async () => {
    const readLeft = vi.fn(async () => 0);
    const { runner } = harness(2, readLeft);
    const content = "Run delete-fixture.ps1 in the project folder using the shell tool.";
    const result = await runner.run(
      turnInput({
        content,
        historyMessages: [{ role: "user", content }],
        policyRunId: "durable-goal-limit",
        providerId: "ollama",
        model: "gemma",
        webMode: "off",
      }),
    );
    expect(result.turnTrace.routing.executionBudget?.profile).toBe("sustained_local_coding");
    expect(readLeft).not.toHaveBeenCalled();
  });
});
