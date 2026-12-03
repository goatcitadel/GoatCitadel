import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ToolInvokeRequest,
  ToolInvokeResult,
} from "@goatcitadel/contracts";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage, createToolCatalog } from "./chat-turn-agent-runner-test-fixtures.js";

const STEER_MESSAGE = { role: "user", content: "[Steer] use metric units" };

const MEMORY_SEARCH_RESULT: ToolInvokeResult = {
  outcome: "executed",
  policyReason: "allowed",
  auditEventId: "audit-memory-search",
  result: { results: [{ title: "Coast", url: "https://example.com/coast", snippet: "The coast is 5 miles away." }] },
};

function memorySearchCompletion(callIndex: number, query: string): ChatCompletionResponse {
  return {
    model: "gpt-5.4",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: `call-memory-search-${callIndex}`,
              type: "function",
              function: { name: "memory_search", arguments: JSON.stringify({ query }) },
            },
          ],
        },
      },
    ],
  };
}

function textCompletion(content: string): ChatCompletionResponse {
  return {
    model: "gpt-5.4",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  };
}

/**
 * Models the stream service's steer drain: each drained steer is recorded
 * (the stream service ingests it as a steered user message) and returned as
 * the `[Steer]` message for the next model call.
 */
function createSteerQueue() {
  const pending: string[] = [];
  const recorded: string[] = [];
  const drainSteers = vi.fn(async () => {
    const drained = pending.splice(0);
    recorded.push(...drained);
    return drained.map((instruction) => ({ role: "user" as const, content: `[Steer] ${instruction}` }));
  });
  return { enqueue: (instruction: string) => pending.push(instruction), recorded, drainSteers };
}

/** Records each request's messages as sent, since the runner keeps appending to its message list. */
function createScriptedCompletion(script: Array<(request: ChatCompletionRequest) => ChatCompletionResponse>): {
  createChatCompletion: ReturnType<typeof vi.fn>;
  sentMessages: Array<Array<Record<string, unknown>>>;
} {
  const sentMessages: Array<Array<Record<string, unknown>>> = [];
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    sentMessages.push(JSON.parse(JSON.stringify(request.messages)) as Array<Record<string, unknown>>);
    const step = script[sentMessages.length - 1];
    if (!step) throw new Error(`Unexpected model call ${sentMessages.length}.`);
    return step(request);
  });
  return { createChatCompletion, sentMessages };
}

function createRunner(createChatCompletion: ReturnType<typeof vi.fn>, invokeTool: ReturnType<typeof vi.fn>) {
  return new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => createToolCatalog(["memory.search"]),
    createChatCompletion: createChatCompletion as never,
    invokeTool: invokeTool as never,
  });
}

function turnInput(sessionId: string, drainSteers?: ChatTurnAgentRunnerInput["drainSteers"]): ChatTurnAgentRunnerInput {
  const content = "How far is the coast from here?";
  return {
    sessionId,
    turnId: randomUUID(),
    userMessageId: `msg-${sessionId}`,
    content,
    mode: "chat",
    providerId: "openai",
    model: "gpt-5.4",
    webMode: "off",
    memoryMode: "off",
    thinkingLevel: "standard",
    toolAutonomy: "safe_auto",
    historyMessages: [{ role: "user", content }],
    ...(drainSteers ? { drainSteers } : {}),
  };
}

describe("ChatTurnAgentRunner mid-turn steers", () => {
  it("delivers a steer queued while a tool runs to the next model call", async () => {
    const steers = createSteerQueue();
    const { createChatCompletion, sentMessages } = createScriptedCompletion([
      () => memorySearchCompletion(1, "distance to the coast"),
      () => textCompletion("The coast is about 8 km away."),
    ]);
    const invokeTool = vi.fn(async (_request: ToolInvokeRequest) => {
      steers.enqueue("use metric units");
      return MEMORY_SEARCH_RESULT;
    });

    const result = await createRunner(createChatCompletion, invokeTool).run(
      turnInput("sess-steer-after-tool", steers.drainSteers),
    );

    expect(invokeTool).toHaveBeenCalledTimes(1);
    expect(createChatCompletion).toHaveBeenCalledTimes(2);
    expect(sentMessages[0]).not.toContainEqual(STEER_MESSAGE);
    expect(sentMessages[1]).toContainEqual(STEER_MESSAGE);
    // The steer follows the tool result it arrived during.
    const toolResultIndex = sentMessages[1]!.findIndex((message) => message.role === "tool");
    expect(toolResultIndex).toBeGreaterThanOrEqual(0);
    expect(sentMessages[1]!.findIndex((message) => message.content === STEER_MESSAGE.content)).toBeGreaterThan(
      toolResultIndex,
    );
    expect(steers.recorded).toEqual(["use metric units"]);
    expect(result.assistantContent).toContain("8 km");
    expect(result.turnTrace.status).toBe("completed");
  });

  it("makes one more model call when a steer arrives during the final answer", async () => {
    const steers = createSteerQueue();
    const { createChatCompletion, sentMessages } = createScriptedCompletion([
      () => {
        steers.enqueue("use metric units");
        return textCompletion("The coast is about 5 miles away.");
      },
      () => textCompletion("The coast is about 8 km away."),
    ]);

    const result = await createRunner(createChatCompletion, vi.fn()).run(
      turnInput("sess-steer-final-answer", steers.drainSteers),
    );

    expect(createChatCompletion).toHaveBeenCalledTimes(2);
    expect(sentMessages[0]).not.toContainEqual(STEER_MESSAGE);
    expect(sentMessages[1]).toContainEqual(STEER_MESSAGE);
    expect(steers.recorded).toEqual(["use metric units"]);
    expect(result.assistantContent).toBe("The coast is about 8 km away.");
    expect(result.turnTrace.status).toBe("completed");
  });

  it("records a final-answer steer without another model call once the loop budget is spent", async () => {
    const steers = createSteerQueue();
    // Web mode "off" allows two model loops: a tool loop, then the final answer.
    const { createChatCompletion } = createScriptedCompletion([
      () => memorySearchCompletion(1, "distance to the coast"),
      () => {
        steers.enqueue("use metric units");
        return textCompletion("The coast is about 5 miles away.");
      },
    ]);
    const invokeTool = vi.fn(async () => MEMORY_SEARCH_RESULT);

    const result = await createRunner(createChatCompletion, invokeTool).run(
      turnInput("sess-steer-budget-spent", steers.drainSteers),
    );

    expect(result.turnTrace.routing.executionBudget?.maxToolLoops).toBe(2);
    expect(invokeTool).toHaveBeenCalledTimes(1);
    expect(createChatCompletion).toHaveBeenCalledTimes(2);
    expect(steers.recorded).toEqual(["use metric units"]);
    expect(result.assistantContent).toBe("The coast is about 5 miles away.");
    expect(result.turnTrace.status).toBe("completed");
  });

  it("leaves model calls and the answer unchanged when no steer is queued", async () => {
    const runScripted = async (drainSteers?: ChatTurnAgentRunnerInput["drainSteers"]) => {
      const { createChatCompletion, sentMessages } = createScriptedCompletion([
        () => memorySearchCompletion(1, "distance to the coast"),
        () => textCompletion("The coast is about 5 miles away."),
      ]);
      const result = await createRunner(
        createChatCompletion,
        vi.fn(async () => MEMORY_SEARCH_RESULT),
      ).run(turnInput("sess-no-steer", drainSteers));
      return { calls: createChatCompletion.mock.calls.length, sentMessages, result };
    };
    const steers = createSteerQueue();

    const withoutDrain = await runScripted();
    const withEmptyDrain = await runScripted(steers.drainSteers);

    expect(withEmptyDrain.calls).toBe(2);
    expect(withEmptyDrain.calls).toBe(withoutDrain.calls);
    expect(withEmptyDrain.sentMessages).toEqual(withoutDrain.sentMessages);
    expect(withEmptyDrain.result.assistantContent).toBe(withoutDrain.result.assistantContent);
    expect(withEmptyDrain.result.turnTrace.status).toBe("completed");
    expect(steers.drainSteers).toHaveBeenCalled();
    expect(steers.recorded).toEqual([]);
  });
});
