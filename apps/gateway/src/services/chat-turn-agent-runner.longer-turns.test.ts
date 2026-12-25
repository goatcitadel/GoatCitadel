import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_PERMISSION_PROFILE_ID,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ToolInvokeResult,
} from "@goatcitadel/contracts";
import { isChatVisibleAnswerCap } from "./anthropic-reasoning-budget.js";
import { ORDINARY_TURN_EXTENSION } from "./chat-agent-budget.js";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";
import { initializeToolLoopGuardState } from "./chat-tool-loop.js";
import { TURN_FINAL_ANSWER_RESERVE_MS } from "./chat-turn-progress-clock.js";

const CONTENT = "Compare my saved notes about the coast, the hills and the river, then summarise them.";
const SESSION_ID = "sess-longer-turn";
/** Stops a script that would otherwise never end when a limit is missing. */
const RUNAWAY_CALLS = 200;

function searchCompletion(step: number, callsPerStep = 1, toolName = "memory_search"): ChatCompletionResponse {
  return {
    model: "glm-5",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "",
          tool_calls: Array.from({ length: callsPerStep }, (_, offset) => {
            const index = (step - 1) * callsPerStep + offset + 1;
            return {
              id: `call-${index}`,
              type: "function" as const,
              function: { name: toolName, arguments: JSON.stringify({ query: `topic number ${index}` }) },
            };
          }),
        },
      },
    ],
  };
}

function textCompletion(content: string): ChatCompletionResponse {
  return {
    model: "glm-5",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  };
}

function turnInput(overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput {
  return {
    sessionId: SESSION_ID,
    turnId: randomUUID(),
    userMessageId: "msg-longer-turn",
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
  };
}

/** `searches` new results, then the answer. A request without tools is the closing answer pass. */
function harness(
  searches: number,
  options: {
    toolMs?: number;
    result?: boolean;
    snippet?: string;
    contextWindow?: number;
    callsPerStep?: number;
    toolName?: string;
    sameResult?: boolean;
    modelMs?: number;
    onAccess?: () => void;
    onToolStarting?: () => void;
    toolResult?: Record<string, unknown>;
    loopDetection?: boolean;
    closing?: () => ChatCompletionResponse;
  } = {},
) {
  let calls = 0;
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    if ((request.tools?.length ?? 0) === 0) {
      if (options.closing) return options.closing();
      return textCompletion("Here is what the notes I reached say about the coast and hills.");
    }
    calls += 1;
    if (options.modelMs) vi.setSystemTime(Date.now() + options.modelMs);
    return calls <= Math.min(searches, RUNAWAY_CALLS)
      ? searchCompletion(calls, options.callsPerStep, options.toolName)
      : textCompletion("The coast, hills and river notes agree on the main points.");
  });
  let invoked = 0;
  const invokeTool = vi.fn(async (): Promise<ToolInvokeResult> => {
    invoked += 1;
    const finding = options.sameResult ? 1 : invoked;
    if (options.toolMs) vi.setSystemTime(Date.now() + options.toolMs);
    return {
      outcome: "executed",
      policyReason: "allowed",
      auditEventId: `audit-${invoked}`,
      ...(options.result === false
        ? {}
        : {
            result: options.toolResult ?? {
              results: [{ title: `Note ${finding}`, snippet: `Finding number ${finding}. ${options.snippet ?? ""}` }],
            },
          }),
    };
  });
  const storage = createMockStorage();
  const { chatTurnTraces } = storage;
  const runner = new ChatTurnAgentRunner({
    storage: {
      ...(storage as object),
      chatTurnTraces: {
        ...chatTurnTraces,
        patch: (turnId: string, patch: Parameters<typeof chatTurnTraces.patch>[1]) => {
          if (patch.status === "waiting_for_tool") options.onToolStarting?.();
          return chatTurnTraces.patch(turnId, patch);
        },
      },
      chatDelegationSteps: {
        get: async (stepId: string) => ({ stepId, runId: "run-1", role: "Researcher", childSessionId: SESSION_ID }),
      },
    } as never,
    listToolCatalog: () => createToolCatalog(["memory.search", "memory.read"]),
    createChatCompletion: createChatCompletion as never,
    invokeTool,
    inspectToolAccess: async () => {
      options.onAccess?.();
      return { allowed: true, requiresApproval: false, reasonCodes: [] };
    },
    ...(options.loopDetection === false
      ? { toolLoopDetection: { ...initializeToolLoopGuardState().config, enabled: false } }
      : {}),
    ...(options.contextWindow ? { getModelContextWindow: () => options.contextWindow } : {}),
  });
  return { runner, createChatCompletion, invokeTool };
}

describe("ordinary Chat turns keep working while they make progress", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finishes work that needs more tool calls than one window", async () => {
    const { runner, invokeTool } = harness(20);
    const result = await runner.run(turnInput());
    expect(invokeTool).toHaveBeenCalledTimes(20);
    expect(result.turnTrace.status).toBe("completed");
    expect(result.turnTrace.failure).toBeUndefined();
    expect(result.assistantContent).toContain("agree on the main points");
  });

  it("counts the time limit from the last new result, not from the start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runner, invokeTool } = harness(4, { toolMs: 100_000 });
    const result = await runner.run(turnInput());
    expect(invokeTool).toHaveBeenCalledTimes(4);
    expect(result.turnTrace.status).toBe("completed");
    expect(result.assistantContent).toContain("agree on the main points");
  });

  it("stops at the total tool-call limit and answers from what it has", async () => {
    const { runner, invokeTool } = harness(Infinity);
    const result = await runner.run(turnInput());
    expect(invokeTool).toHaveBeenCalledTimes(ORDINARY_TURN_EXTENSION.totalToolRuns);
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "tool_run_budget_exceeded",
      recommendedAction: "continue_from_partial",
    });
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
  });

  it("writes the closing answer from all of the work and the conversation, not only the last results", async () => {
    const { runner, createChatCompletion } = harness(Infinity);
    await runner.run(
      turnInput({
        historyMessages: [
          { role: "user", content: "My cabin is near the coast." },
          { role: "assistant", content: "Noted: the cabin is near the coast." },
          { role: "user", content: CONTENT },
        ],
      }),
    );
    const closing = JSON.stringify(createChatCompletion.mock.calls.at(-1)?.[0].messages);
    expect(closing).toContain("the cabin is near the coast");
    for (const finding of [1, 40, ORDINARY_TURN_EXTENSION.totalToolRuns]) {
      expect(closing).toContain(`Finding number ${finding}.`);
    }
  });

  it("does not let a batch of reads go past the total", async () => {
    const { runner, invokeTool } = harness(Infinity, { callsPerStep: 3, toolName: "memory_read" });
    const result = await runner.run(turnInput({ webMode: "deep" }));
    expect(invokeTool.mock.calls.length).toBeLessThanOrEqual(ORDINARY_TURN_EXTENSION.totalToolRuns);
    expect(result.turnTrace.failure?.failureClass).toBe("tool_run_budget_exceeded");
  });

  it("stops at the total time limit with time left for the answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runner, invokeTool } = harness(Infinity, { toolMs: 200_000 });
    const result = await runner.run(turnInput());
    expect(invokeTool.mock.calls.length).toBeLessThanOrEqual(ORDINARY_TURN_EXTENSION.totalBudgetMs / 200_000);
    expect(invokeTool.mock.calls.length).toBeGreaterThan(5);
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "turn_budget_exceeded",
      recommendedAction: "continue_from_partial",
    });
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
  });

  it("starts no tool when saving its progress used up the time for gathering", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let starting = 0;
    const { runner, invokeTool } = harness(Infinity, {
      toolMs: 100_000,
      onToolStarting: () => {
        starting += 1;
        if (starting === 16) vi.setSystemTime(Date.now() + 150_000);
      },
    });
    const result = await runner.run(turnInput());
    expect(starting).toBe(16);
    expect(invokeTool).toHaveBeenCalledTimes(15);
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "turn_budget_exceeded",
      recommendedAction: "continue_from_partial",
    });
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
  });

  it("answers from what it has before the results outgrow the model's context", async () => {
    const { runner, invokeTool } = harness(Infinity, {
      snippet: "coast hills river ".repeat(300),
      contextWindow: 40_000,
    });
    const result = await runner.run(turnInput());
    expect(invokeTool.mock.calls.length).toBeGreaterThan(4);
    expect(invokeTool.mock.calls.length).toBeLessThan(40);
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "turn_budget_exceeded",
      message: expect.stringContaining("can read at once"),
    });
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
  });

  it("still stops when two windows in a row return nothing new", async () => {
    const { runner, invokeTool } = harness(Infinity, { result: false });
    const result = await runner.run(turnInput());
    expect(invokeTool.mock.calls.length).toBeLessThanOrEqual(14);
    expect(result.turnTrace.failure?.failureClass).toBe("tool_loop_guard");
  });

  it("does not count the same result again as progress", async () => {
    const { runner, invokeTool } = harness(Infinity, { sameResult: true });
    const result = await runner.run(turnInput());
    expect(invokeTool.mock.calls.length).toBeLessThanOrEqual(21);
    expect(result.turnTrace.failure?.failureClass).toBe("tool_loop_guard");
  });

  it("does not count the same finished helper again as progress", async () => {
    const { runner, invokeTool } = harness(Infinity, {
      toolResult: { status: "completed", content: "same" },
      loopDetection: false,
    });
    const result = await runner.run(turnInput());
    expect(invokeTool.mock.calls.length).toBeLessThanOrEqual(21);
    expect(result.turnTrace.failure?.failureClass).toBe("tool_loop_guard");
  });

  it.each([
    ["the model call", 0],
    ["the access check", 100_000],
  ])("starts no batch of reads once %s used up the gathering time", async (_name, accessMs) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startedAt = Date.now();
    const { runner, invokeTool, createChatCompletion } = harness(Infinity, {
      callsPerStep: 3,
      toolName: "memory_read",
      modelMs: 100_000,
      // One slow check that begins just before the cut-off and ends after it.
      onAccess: () => {
        if (createChatCompletion.mock.calls.length === 0) return;
        const elapsed = Date.now() - startedAt;
        if (accessMs > 0 && elapsed < lastStartMs() && elapsed + accessMs >= lastStartMs()) {
          vi.setSystemTime(Date.now() + accessMs);
        }
      },
    });
    const lastStartMs = (): number =>
      ORDINARY_TURN_EXTENSION.totalBudgetMs -
      createChatCompletion.mock.calls[0]![0].timeoutMs! -
      TURN_FINAL_ANSWER_RESERVE_MS;
    const starts: number[] = [];
    const invoke = invokeTool.getMockImplementation()!;
    invokeTool.mockImplementation(async () => {
      starts.push(Date.now() - startedAt);
      return invoke();
    });
    const result = await runner.run(turnInput({ webMode: "deep" }));
    expect(result.turnTrace.failure?.failureClass).toBe("turn_budget_exceeded");
    expect(starts.length).toBeGreaterThan(5);
    expect(Math.max(...starts)).toBeLessThan(lastStartMs());
  });

  it.each<[string, () => ChatCompletionResponse]>([
    ["comes back empty", () => textCompletion("")],
    [
      "fails",
      () => {
        throw new Error("provider unavailable");
      },
    ],
  ])("stays partial when the closing answer %s", async (_name, closing) => {
    const { runner } = harness(Infinity, { closing });
    const result = await runner.run(turnInput());
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "tool_run_budget_exceeded",
      recommendedAction: "continue_from_partial",
    });
    expect(result.assistantContent.trim()).not.toBe("");
  });

  it("keeps the answer from the work so far when a requested presentation was not made", async () => {
    const content = "Research my saved notes about the coast, then create a PowerPoint presentation about them.";
    const { runner } = harness(Infinity);
    const result = await runner.run(turnInput({ content, historyMessages: [{ role: "user", content }] }));
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "tool_run_budget_exceeded",
      recommendedAction: "continue_from_partial",
    });
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
    expect(result.assistantContent).toContain("No downloadable PowerPoint was produced.");
  });

  it("still fails a requested presentation when the turn did not reach a total limit", async () => {
    const content = "Research my saved notes about the coast, then create a PowerPoint presentation about them.";
    const { runner } = harness(2);
    const result = await runner.run(turnInput({ content, historyMessages: [{ role: "user", content }] }));
    expect(result.turnTrace.status).toBe("failed");
    expect(result.assistantContent).toContain("No downloadable PowerPoint was produced.");
  });

  it("gives the closing answer the same room as any other answer", async () => {
    const { runner, createChatCompletion } = harness(Infinity);
    await runner.run(turnInput());
    const gathering = createChatCompletion.mock.calls[0]![0];
    const closing = createChatCompletion.mock.calls.at(-1)![0];
    expect(gathering.max_tokens).toBeGreaterThan(0);
    expect(closing.max_tokens).toBe(gathering.max_tokens);
    expect(isChatVisibleAnswerCap(closing)).toBe(true);
  });

  it.each<[string, Partial<ChatTurnAgentRunnerInput>, number]>([
    ["Quick", { webMode: "quick" }, 3],
    ["heartbeat", { permissionProfileId: HEARTBEAT_PERMISSION_PROFILE_ID }, 7],
    ["scheduled", { permissionProfileId: SCHEDULED_TURN_PERMISSION_PROFILE_ID }, 7],
    ["delegated", { parentDelegationStepId: "step-1" }, 7],
  ])("keeps %s turns within one window", async (_name, overrides, limit) => {
    const { runner, invokeTool } = harness(Infinity);
    await runner.run(turnInput(overrides));
    expect(invokeTool.mock.calls.length).toBeGreaterThan(0);
    expect(invokeTool.mock.calls.length).toBeLessThanOrEqual(limit);
  });
});
