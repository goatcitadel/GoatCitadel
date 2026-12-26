import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatReplyLimits,
  ChatToolRunRecord,
} from "@goatcitadel/contracts";
import { createDefaultToolRegistry } from "@goatcitadel/policy-engine";
import {
  applyCodingToolReceipts,
  buildCodingCheckpoint,
  type CodingRunCheckpoint,
} from "./chat-sustained-coding-state.js";
import { ChatTurnAgentRunner } from "./chat-turn-agent-runner.js";
import { createMockStorage } from "./chat-turn-agent-runner-test-fixtures.js";

const REQUEST = "Build Example.ps1 and run tests.ps1.";
const FILE = "C:\\work\\Example.ps1";
const TEST_FILE = "C:\\work\\tests.ps1";
const MINUTE_MS = 60_000;
const CLOSING = "Example.ps1 is written, but its tests still fail.";
const UNVERIFIED = "I cannot verify that the coding task is complete from the recorded tool results.";
/** Stops a script that would otherwise never end when a limit is missing. */
const RUNAWAY_CALLS = 400;

interface Step {
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

/** An edit, then a test that fails in a new way, so every window makes progress. */
const workStep = (index: number, output = ""): Step =>
  index % 2 === 0
    ? { tool: "fs.write", args: { path: FILE, content: `version ${index}` }, result: { path: FILE } }
    : {
        tool: "tests.run",
        args: { command: `powershell.exe -File tests.ps1 -Round ${index}` },
        result: { exitCode: 1, stdout: `Round ${index} failed. ${output}` },
      };

/** What the evidence rules ask for: a passing test after the last edit, then a fresh look at both files. */
const FINISH: readonly Step[] = [
  { tool: "fs.write", args: { path: TEST_FILE, content: "final" }, result: { path: TEST_FILE } },
  {
    tool: "tests.run",
    args: { command: "powershell.exe -File tests.ps1" },
    result: { exitCode: 0, stdout: "27/27 tests passed" },
  },
  { tool: "fs.stat", args: { path: FILE }, result: { path: FILE, isFile: true } },
  { tool: "fs.stat", args: { path: TEST_FILE }, result: { path: TEST_FILE, isFile: true } },
];

const input = {
  sessionId: "session-1",
  turnId: "turn-1",
  userMessageId: "user-1",
  content: REQUEST,
  mode: "chat" as const,
  providerId: "llamacpp",
  model: "local-model",
  webMode: "off" as const,
  memoryMode: "off" as const,
  retrievalMode: "standard" as const,
  thinkingLevel: "standard" as const,
  toolAutonomy: "safe_auto" as const,
  historyMessages: [{ role: "user" as const, content: REQUEST }],
  policyRunId: "run-1",
  executionProfile: "sustained_local_coding" as const,
};

interface HarnessOptions {
  /** Edits and failing tests before the work is finished. */
  work: number;
  limits?: ChatReplyLimits;
  /** What the operator entered for the model, if anything. */
  knownWindow?: number;
  /** What the model server can really read. */
  serverTokens?: number;
  /** The server's own measure of a token. */
  charsPerToken?: number;
  /** Drops the oldest messages without a word, as Ollama does. Otherwise the server refuses, as llama.cpp does. */
  dropsOldest?: boolean;
  reportsUsage?: boolean;
  toolMs?: number;
  output?: string;
  closing?: () => string;
  saved?: { steps: number; state?: Partial<CodingRunCheckpoint> };
}

function harness(options: HarnessOptions) {
  const storage = createMockStorage() as Record<string, unknown>;
  const checkpoints: Array<{ state: Record<string, unknown>; createdAt: string }> = [];
  const savedSteps = Array.from({ length: options.saved?.steps ?? 0 }, (_, index) => workStep(index, options.output));
  if (options.saved) {
    const toolStore = (storage as { chatToolRuns: { create: (run: ChatToolRunRecord) => ChatToolRunRecord } })
      .chatToolRuns;
    const receipts = savedSteps.map((step, index) =>
      toolStore.create({
        toolRunId: `saved-${index}`,
        turnId: input.turnId,
        sessionId: input.sessionId,
        toolName: step.tool,
        args: step.args,
        result: step.result,
        status: "executed",
        startedAt: "2026-09-25T00:00:00Z",
      }),
    );
    const fresh = buildCodingCheckpoint({
      turnId: input.turnId,
      userMessageId: input.userMessageId,
      request: REQUEST,
      webOff: true,
    });
    checkpoints.push({
      state: {
        ...applyCodingToolReceipts(fresh, receipts),
        toolCallsConsumed: receipts.length,
        windowToolCursor: receipts.length,
        ...options.saved.state,
      },
      createdAt: new Date().toISOString(),
    });
  }
  storage.durableRuns = {
    getLatestCheckpointByKind: async () => checkpoints.at(-1),
    createCheckpoint: async (checkpoint: { state: Record<string, unknown>; createdAt: string }) => {
      checkpoints.push(checkpoint);
      return { ...checkpoint, checkpointId: `checkpoint-${checkpoints.length}` };
    },
  };

  let asked = 0;
  const nextStep = (): Step | undefined => {
    const index = asked;
    asked += 1;
    return index < Math.min(options.work, RUNAWAY_CALLS)
      ? workStep(savedSteps.length + index, options.output)
      : FINISH[index - options.work];
  };
  const server = {
    refusals: 0,
    /** Size of every request the server read, with tools or without. */
    read: [] as Array<{ tokens: number; closing: boolean }>,
    lastWork: "",
    lastClosing: "",
  };
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest): Promise<ChatCompletionResponse> => {
    const characters = JSON.stringify([request.messages, request.tools ?? []]).length;
    const tokens = Math.ceil(characters / (options.charsPerToken ?? 4));
    const room = options.serverTokens ?? Number.POSITIVE_INFINITY;
    if (tokens > room && !options.dropsOldest) {
      server.refusals += 1;
      throw new Error(
        `chat completion failed (400 Bad Request): {"error":{"code":400,"message":"request (${tokens} tokens) exceeds the available context size (${room} tokens), try increasing it","type":"exceed_context_size_error"}}`,
      );
    }
    const closing = (request.tools?.length ?? 0) === 0;
    server.read.push({ tokens, closing });
    const usage =
      options.reportsUsage === false ? {} : { usage: { prompt_tokens: Math.min(tokens, room), completion_tokens: 40 } };
    const reply = (message: Record<string, unknown>, finishReason: string) =>
      ({
        model: "local-model",
        choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", ...message } }],
        ...usage,
      }) as unknown as ChatCompletionResponse;
    if (closing) {
      server.lastClosing = JSON.stringify(request.messages);
      return reply({ content: options.closing ? options.closing() : CLOSING }, "stop");
    }
    server.lastWork = JSON.stringify(request.messages);
    const step = nextStep();
    if (!step) return reply({ content: "27/27 tests passed. Both files are present." }, "stop");
    const call = { name: step.tool, arguments: JSON.stringify(step.args) };
    pending.push(step);
    return reply(
      { content: null, tool_calls: [{ id: `call-${asked}`, type: "function", function: call }] },
      "tool_calls",
    );
  });
  const pending: Step[] = [];
  const invokeTool = vi.fn(async () => {
    if (options.toolMs) vi.setSystemTime(Date.now() + options.toolMs);
    return { outcome: "executed" as const, result: pending.shift()!.result };
  });
  const names = new Set([...FINISH, workStep(0), workStep(1)].map((step) => step.tool));
  const runner = new ChatTurnAgentRunner({
    storage: storage as never,
    listToolCatalog: () =>
      createDefaultToolRegistry()
        .toCatalog()
        .filter((tool) => names.has(tool.toolName)),
    evaluateToolAccess: async ({ toolName }: { toolName: string }) => ({
      toolName,
      allowed: true,
      requiresApproval: false,
      reasonCodes: [],
    }),
    createChatCompletion,
    invokeTool: invokeTool as never,
    readReplyLimits: () => options.limits,
    ...(options.knownWindow ? { getModelContextWindow: () => options.knownWindow } : {}),
  });
  return { runner, server, invokeTool, checkpoints, createChatCompletion };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("coding on a local model has no limit of its own", () => {
  it("goes on past 120 tool calls and 90 active minutes until the work is proved", async () => {
    const { runner, invokeTool } = harness({ work: 150, toolMs: MINUTE_MS });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(154);
    expect(turnTrace.status).toBe("completed");
    expect(turnTrace.failure).toBeUndefined();
    expect(assistantContent).toContain("27/27 tests passed");
    expect(turnTrace.routing.codingRun).toMatchObject({ toolRunsUsed: 154, activeUsedMs: 154 * MINUTE_MS });
    expect(turnTrace.routing.codingRun).not.toHaveProperty("toolRunLimit");
    expect(turnTrace.routing.codingRun).not.toHaveProperty("activeLimitMs");
  });

  it("goes on from a checkpoint that an earlier release had stopped at its limit", async () => {
    const { runner, invokeTool, server } = harness({
      work: 4,
      saved: {
        steps: 120,
        state: {
          activeUsedMs: 90 * MINUTE_MS,
          windowIndex: 14,
          windowStartActiveMs: 85 * MINUTE_MS,
          nextAction: "Stopped at the sustained coding limit.",
        },
      },
    });
    const { turnTrace } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(8);
    expect(turnTrace.status).toBe("completed");
    expect(turnTrace.routing.codingRun?.toolRunsUsed).toBe(128);
    expect(server.lastWork).toContain("Resume the original coding request");
    expect(server.lastWork).not.toContain("Stopped at");
  });

  it("still stops after two windows without a new diagnostic, file or test result", async () => {
    const { runner, invokeTool, createChatCompletion } = harness({ work: 0 });
    const read = { name: "fs.stat", arguments: JSON.stringify({ path: FILE }) };
    let calls = 0;
    createChatCompletion.mockImplementation(async () => {
      calls += 1;
      const call = { ...read, arguments: JSON.stringify({ path: `C:\\work\\file-${calls}.txt` }) };
      const message = {
        role: "assistant",
        content: null,
        tool_calls: [{ id: `call-${calls}`, type: "function", function: call }],
      };
      return {
        model: "local-model",
        choices: [{ index: 0, finish_reason: "tool_calls", message }],
      } as unknown as ChatCompletionResponse;
    });
    invokeTool.mockResolvedValue({ outcome: "executed", result: { isFile: true } });
    const { turnTrace } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(16);
    expect(turnTrace.status).toBe("partial");
    expect(turnTrace.failure?.failureClass).toBe("tool_loop_guard");
    expect(turnTrace.failure).not.toHaveProperty("replyStop");
  });

  it.each<[string, ChatReplyLimits | undefined, RegExp]>([
    ["no limit", undefined, /Coding window 3\. Active time used 960000 ms; tool calls 16\.\\n/u],
    [
      "both limits",
      { maxMinutes: 500, maxToolCalls: 600 },
      /Coding window 3\. Active time used 960000 of 30000000 ms; tool calls 16 of 600\.\\n/u,
    ],
  ])("tells the model what the run has used, with %s", async (_name, limits, expected) => {
    const { runner, server } = harness({ work: 16, toolMs: MINUTE_MS, limits });
    await runner.run(input);
    expect(server.lastWork).toMatch(expected);
  });
});

describe("the limits the user set apply to coding on a local model", () => {
  it("stops at the tool-call limit, counted over all windows, and keeps the work", async () => {
    const { runner, invokeTool, server } = harness({ work: Infinity, limits: { maxToolCalls: 30 } });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(30);
    expect(turnTrace.status).toBe("partial");
    expect(turnTrace.failure).toMatchObject({
      failureClass: "tool_run_budget_exceeded",
      recommendedAction: "continue_from_partial",
      replyStop: "user_limit",
      message: "This reply reached the limit you set (30 tool calls) before the work was finished.",
    });
    expect(server.lastClosing).toContain("Round 29 failed");
    expect(assistantContent).toContain(CLOSING);
    expect(assistantContent).toContain(UNVERIFIED);
    expect(assistantContent).toContain("- No passing test receipt after the last source edit");
    expect(turnTrace.routing.codingRun).toMatchObject({ toolRunLimit: 30, toolRunsUsed: 30 });
    expect(turnTrace.routing.codingRun).not.toHaveProperty("activeLimitMs");
    expect(turnTrace.routing.codingRun?.unmetCriteria).toContain("No passing test receipt after the last source edit");
  });

  it("stops at the minutes limit, counted over all windows", async () => {
    const { runner, invokeTool } = harness({ work: Infinity, limits: { maxMinutes: 45 }, toolMs: MINUTE_MS });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(45);
    expect(turnTrace.failure).toMatchObject({
      failureClass: "turn_budget_exceeded",
      recommendedAction: "continue_from_partial",
      replyStop: "user_limit",
      message: "This reply reached the limit you set (45 minutes) before the work was finished.",
    });
    expect(assistantContent).toContain(CLOSING);
    expect(turnTrace.routing.codingRun).toMatchObject({ activeLimitMs: 45 * MINUTE_MS });
    expect(turnTrace.routing.codingRun).not.toHaveProperty("toolRunLimit");
  });

  it.each<[string, ChatReplyLimits]>([
    ["tool calls", { maxToolCalls: 25 }],
    ["minutes", { maxMinutes: 25 }],
  ])("counts the %s used before a restart", async (_name, limits) => {
    const { runner, invokeTool } = harness({
      work: Infinity,
      limits,
      toolMs: MINUTE_MS,
      saved: {
        steps: 20,
        state: { activeUsedMs: 20 * MINUTE_MS, windowIndex: 2, windowStartActiveMs: 16 * MINUTE_MS },
      },
    });
    const { turnTrace } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(5);
    expect(turnTrace.failure?.replyStop).toBe("user_limit");
  });

  it("does not count time spent waiting for an approval", async () => {
    const { runner, invokeTool } = harness({
      work: Infinity,
      limits: { maxMinutes: 25 },
      toolMs: MINUTE_MS,
      saved: {
        steps: 20,
        state: {
          activeUsedMs: 20 * MINUTE_MS,
          windowIndex: 2,
          windowStartActiveMs: 16 * MINUTE_MS,
          activeSegmentStartedAt: new Date(Date.now() - 300 * MINUTE_MS).toISOString(),
          nextAction: "Waiting for approval of fs.write.",
        },
      },
    });
    const { turnTrace } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(5);
    expect(turnTrace.routing.codingRun?.activeUsedMs).toBe(25 * MINUTE_MS);
  });

  it("holds even when the model answers without calling a tool", async () => {
    const { runner, invokeTool, createChatCompletion } = harness({ work: 0, limits: { maxMinutes: 3 } });
    createChatCompletion.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + MINUTE_MS);
      return {
        model: "local-model",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "All tests passed." } }],
      } as unknown as ChatCompletionResponse;
    });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(createChatCompletion).toHaveBeenCalledTimes(3);
    expect(turnTrace.failure?.replyStop).toBe("user_limit");
    expect(assistantContent).not.toContain("All tests passed.");
    expect(assistantContent).toContain(UNVERIFIED);
  });

  it.each([
    ["names the limit when it cut the work short", 3, "partial", "user_limit"],
    ["completes when the work was done", 2, "completed", undefined],
  ] as const)("%s, in a request that names no file or test", async (_name, wanted, status, replyStop) => {
    const { runner, invokeTool, createChatCompletion } = harness({ work: 0, limits: { maxToolCalls: 2 } });
    const content = "Debug the project.";
    let calls = 0;
    createChatCompletion.mockImplementation(async (request) => {
      const work = (request.tools?.length ?? 0) > 0 && calls < wanted;
      if (work) calls += 1;
      const call = { name: "fs.stat", arguments: JSON.stringify({ path: `C:\\work\\file-${calls}.txt` }) };
      const message = work
        ? { role: "assistant", content: null, tool_calls: [{ id: `call-${calls}`, type: "function", function: call }] }
        : { role: "assistant", content: "Looked at two files so far." };
      return {
        model: "local-model",
        choices: [{ index: 0, finish_reason: work ? "tool_calls" : "stop", message }],
      } as unknown as ChatCompletionResponse;
    });
    invokeTool.mockResolvedValue({ outcome: "executed", result: { isFile: true } });
    const { turnTrace, assistantContent } = await runner.run({
      ...input,
      content,
      historyMessages: [{ role: "user", content }],
    });
    expect(invokeTool).toHaveBeenCalledTimes(2);
    expect(turnTrace.status).toBe(status);
    expect(turnTrace.failure?.replyStop).toBe(replyStop);
    expect(assistantContent).toContain("Looked at two files so far.");
  });

  it.each<[string, ChatReplyLimits, number, string]>([
    ["may still answer at the tool-call limit", { maxToolCalls: 6 }, 7, "completed"],
    ["may not at the minutes limit", { maxMinutes: 6 }, 6, "partial"],
    ["may not when both limits are reached", { maxToolCalls: 6, maxMinutes: 6 }, 6, "partial"],
  ])("%s, once every check is recorded", async (_name, limits, workRequests, status) => {
    const { runner, server, invokeTool } = harness({ work: 2, limits, toolMs: MINUTE_MS });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(invokeTool).toHaveBeenCalledTimes(6);
    expect(server.read.filter((request) => !request.closing)).toHaveLength(workRequests);
    expect(turnTrace.status).toBe(status);
    expect(turnTrace.failure?.message).toBe(
      status === "partial"
        ? "This reply reached the limit you set (6 minutes) before the work was finished."
        : undefined,
    );
    expect(assistantContent).not.toContain(UNVERIFIED);
  });

  it("drops a closing answer that claims more than the results show", async () => {
    const { runner } = harness({
      work: Infinity,
      limits: { maxToolCalls: 10 },
      closing: () => "All tests passed. The project is complete.",
    });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(turnTrace.status).toBe("partial");
    expect(assistantContent).not.toContain("All tests passed");
    expect(assistantContent).toContain(UNVERIFIED);
  });

  it("says in plain words that it stopped when the model writes no closing answer", async () => {
    const { runner } = harness({
      work: Infinity,
      limits: { maxToolCalls: 10 },
      closing: () => {
        throw new Error("provider unavailable");
      },
    });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(turnTrace.failure?.replyStop).toBe("user_limit");
    expect(assistantContent).toMatch(/^I stopped before the work was finished\./u);
    expect(assistantContent).toContain(UNVERIFIED);
    expect(assistantContent).not.toContain("send explicit query");
  });
});

describe("a long coding run and the model's context window", () => {
  it.each<[string, number]>([
    ["about as many tokens as we estimate", 4],
    ["many more tokens than we estimate", 2],
  ])("stops before a known window is full when the server counts %s", async (_name, charsPerToken) => {
    const window = 80_000;
    const { runner, server, invokeTool } = harness({
      work: Infinity,
      knownWindow: window,
      serverTokens: window,
      charsPerToken,
      // Short enough that no result is moved to a file.
      output: "expected 4 but got 5; ".repeat(50),
    });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(invokeTool.mock.calls.length).toBeGreaterThan(120);
    expect(server.refusals).toBe(0);
    // Nothing is taken out of the conversation: it still holds the first result, and no request is shorter than the last.
    expect(server.lastWork).toContain("Round 1 failed");
    const work = server.read.filter((request) => !request.closing).map((request) => request.tokens);
    expect(work).toEqual([...work].sort((left, right) => left - right));
    expect(Math.max(...work)).toBeLessThan(window);
    expect(turnTrace.status).toBe("partial");
    expect(turnTrace.failure).toMatchObject({
      failureClass: "turn_budget_exceeded",
      recommendedAction: "continue_from_partial",
      replyStop: "context_full",
      message: expect.stringContaining("can read at once"),
    });
    expect(assistantContent).toContain(CLOSING);
    expect(assistantContent).toContain(UNVERIFIED);
  });

  it("does not make up a window it does not know", async () => {
    const { runner, server } = harness({ work: 120, output: "expected 4 but got 5; ".repeat(500) });
    const { turnTrace } = await runner.run(input);
    expect(Math.max(...server.read.map((request) => request.tokens))).toBeGreaterThan(128_000);
    expect(turnTrace.status).toBe("completed");
  });

  it.each<[string, Partial<HarnessOptions>]>([
    ["reports what it read", {}],
    ["reports no usage", { reportsUsage: false }],
    ["has less room than the settings say", { knownWindow: 128_000 }],
    ["counts many more tokens than we estimate", { charsPerToken: 2 }],
    [
      "refuses the first request after a restart",
      {
        saved: {
          steps: 60,
          state: { activeUsedMs: 60 * MINUTE_MS, windowIndex: 7, windowStartActiveMs: 56 * MINUTE_MS },
        },
      },
    ],
  ])("ends with the work kept when a server that %s says the request is too long", async (_name, options) => {
    const serverTokens = 40_960;
    const { runner, server } = harness({
      work: Infinity,
      serverTokens,
      output: "expected 4 but got 5; ".repeat(250),
      ...options,
    });
    const { turnTrace, assistantContent } = await runner.run(input);
    expect(server.refusals).toBe(1);
    expect(server.read.at(-1)).toMatchObject({ closing: true });
    expect(server.read.at(-1)!.tokens).toBeLessThan(serverTokens * 0.75);
    expect(turnTrace.status).toBe("partial");
    expect(turnTrace.failure).toMatchObject({
      recommendedAction: "continue_from_partial",
      replyStop: "context_full",
    });
    expect(assistantContent).toContain(CLOSING);
    expect(assistantContent).toContain(UNVERIFIED);
  });

  it("fits the closing answer to what a server that drops messages has really read", async () => {
    const serverTokens = 16_384;
    const { runner, server } = harness({
      work: Infinity,
      serverTokens,
      dropsOldest: true,
      limits: { maxToolCalls: 60 },
      output: "expected 4 but got 5; ".repeat(250),
    });
    const { turnTrace } = await runner.run(input);
    expect(turnTrace.failure?.replyStop).toBe("user_limit");
    expect(server.read.at(-2)!.tokens).toBeGreaterThan(serverTokens);
    expect(server.read.at(-1)).toMatchObject({ closing: true });
    expect(server.read.at(-1)!.tokens).toBeLessThan(serverTokens);
  });

  it("still fails when the very first request is too long", async () => {
    const { runner, invokeTool } = harness({ work: Infinity, serverTokens: 100 });
    const { turnTrace } = await runner.run(input);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(turnTrace.status).toBe("failed");
    expect(turnTrace.failure).toMatchObject({ failureClass: "context_too_long" });
    expect(turnTrace.failure).not.toHaveProperty("replyStop");
  });
});
