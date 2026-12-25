import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest, ChatCompletionResponse, ToolInvokeResult } from "@goatcitadel/contracts";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";
import { DailySpendingLimitError } from "./daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "./llm-dispatch-guard.js";

const CONTENT = "Compare my saved notes about the coast, the hills and the river, then summarise them.";
const REASON = "Today's spending limit is reached: $10.04 of $10.00 used.";

const completion = (message: object, finish_reason = "stop"): ChatCompletionResponse => ({
  model: "glm-5",
  choices: [{ index: 0, message: { role: "assistant", content: "", ...message }, finish_reason }],
});

function turnInput(overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput {
  return {
    sessionId: "sess-daily-spending",
    turnId: randomUUID(),
    userMessageId: "msg-daily-spending",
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

/** Every model call asks for one more search. The limit is reached once `reached` says so. */
function harness(options: {
  reached: (counts: { modelCalls: number; toolCalls: number }) => boolean;
  callsPerStep?: number;
  closing?: () => ChatCompletionResponse;
  readStop?: boolean;
  tools?: string[];
}) {
  const counts = { modelCalls: 0, toolCalls: 0 };
  let closingAnswer = false;
  const refuse = () => new LlmDispatchGuardRejectedError(new DailySpendingLimitError(REASON));
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    if (options.reached(counts) && !closingAnswer) throw refuse();
    if ((request.tools?.length ?? 0) === 0)
      return options.closing?.() ?? completion({ content: "Here is what the notes I reached say about the coast." });
    counts.modelCalls += 1;
    return completion(
      {
        tool_calls: Array.from({ length: options.callsPerStep ?? 1 }, (_, index) => ({
          id: `call-${counts.modelCalls}-${index}`,
          type: "function",
          function: {
            name: "memory_search",
            arguments: JSON.stringify({ query: `topic ${counts.modelCalls}-${index}` }),
          },
        })),
      },
      "tool_calls",
    );
  });
  const invokeTool = vi.fn(async (): Promise<ToolInvokeResult> => {
    counts.toolCalls += 1;
    return {
      outcome: "executed",
      policyReason: "allowed",
      auditEventId: `audit-${counts.toolCalls}`,
      result: { results: [{ title: `Note ${counts.toolCalls}`, snippet: `Finding number ${counts.toolCalls}.` }] },
    };
  });
  const runner = new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => createToolCatalog(options.tools ?? ["memory.search"]),
    createChatCompletion: createChatCompletion as never,
    invokeTool,
    inspectToolAccess: async () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
    dailySpending: {
      readStopFor: async () => (options.readStop !== false && options.reached(counts) ? REASON : undefined),
      runClosingAnswer: async (work) => {
        closingAnswer = true;
        try {
          return await work();
        } finally {
          closingAnswer = false;
        }
      },
    },
  });
  return { runner, createChatCompletion, invokeTool };
}

const KEPT = { failureClass: "budget_exceeded", message: REASON, recommendedAction: "change_spending_limit" };

describe("a Chat reply at the daily spending limit", () => {
  it("shows only the limit when the first model call is refused, and tries nothing else", async () => {
    const { runner, createChatCompletion, invokeTool } = harness({ reached: () => true, readStop: false });
    const result = await runner.run(turnInput());
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(result.assistantContent).toBe(REASON);
    expect(result.turnTrace.status).toBe("failed");
    expect(result.turnTrace.failure).toMatchObject({
      failureClass: "budget_exceeded",
      message: REASON,
      recommendedAction: "change_spending_limit",
    });
  });

  it.each([
    ["web search", { content: "Search the web for the latest ferry timetable changes in Norway." }],
    ["quick web search", { content: "Search the web for the latest ferry news in Norway.", webMode: "quick" }],
    ["current time", { content: "What time is it right now?" }],
  ] as [string, Partial<ChatTurnAgentRunnerInput>][])(
    "looks nothing up for a new message at the limit: %s",
    async (_name, overrides) => {
      const message = turnInput({
        ...overrides,
        historyMessages: [{ role: "user", content: overrides.content ?? CONTENT }],
      });
      const tools = ["browser.search", "browser.navigate", "time.now"];
      const allowed = harness({ reached: () => false, tools });
      await allowed.runner.run({ ...message, turnId: randomUUID() });
      expect(allowed.invokeTool).toHaveBeenCalled();

      const { runner, createChatCompletion, invokeTool } = harness({ reached: () => true, tools });
      const result = await runner.run(message);
      expect(invokeTool).not.toHaveBeenCalled();
      expect(createChatCompletion).not.toHaveBeenCalled();
      expect(result.assistantContent).toBe(REASON);
      expect(result.turnTrace.status).toBe("failed");
      expect(result.turnTrace.failure).toMatchObject(KEPT);
    },
  );

  it("starts no tool when the first model call used up the day", async () => {
    const { runner, createChatCompletion, invokeTool } = harness({ reached: ({ modelCalls }) => modelCalls >= 1 });
    const result = await runner.run(turnInput());
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    expect(invokeTool).not.toHaveBeenCalled();
    expect(result.assistantContent).toBe(REASON);
    expect(result.turnTrace.status).toBe("failed");
  });

  it.each([
    ["ordinary Chat", {}],
    ["one window only", { singleWindow: true } as Partial<ChatTurnAgentRunnerInput>],
  ])("keeps the finished work and makes one closing call: %s", async (_name, overrides) => {
    const { runner, createChatCompletion, invokeTool } = harness({ reached: ({ toolCalls }) => toolCalls >= 2 });
    const result = await runner.run(turnInput(overrides));
    expect(invokeTool).toHaveBeenCalledTimes(2);
    expect(createChatCompletion).toHaveBeenCalledTimes(3);
    const closing = JSON.stringify(createChatCompletion.mock.calls.at(-1)?.[0].messages);
    expect(closing).toContain("Finding number 1.");
    expect(closing).toContain("Finding number 2.");
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject(KEPT);
  });

  it("starts no further tool from the same step", async () => {
    const { runner, invokeTool } = harness({ reached: ({ toolCalls }) => toolCalls >= 1, callsPerStep: 3 });
    const result = await runner.run(turnInput());
    expect(invokeTool).toHaveBeenCalledTimes(1);
    expect(result.turnTrace.failure).toMatchObject(KEPT);
  });

  it("keeps the work when the limit is reached between the check and the call", async () => {
    const { runner } = harness({ reached: ({ toolCalls }) => toolCalls >= 1, readStop: false });
    const result = await runner.run(turnInput());
    expect(result.assistantContent).toContain("Here is what the notes I reached say");
    expect(result.turnTrace.failure).toMatchObject(KEPT);
  });

  it("stays partial when the closing call fails", async () => {
    const { runner } = harness({
      reached: ({ toolCalls }) => toolCalls >= 1,
      closing: () => {
        throw new Error("provider unavailable");
      },
    });
    const result = await runner.run(turnInput());
    expect(result.assistantContent.trim()).not.toBe("");
    expect(result.turnTrace.status).toBe("partial");
    expect(result.turnTrace.failure).toMatchObject(KEPT);
  });
});
