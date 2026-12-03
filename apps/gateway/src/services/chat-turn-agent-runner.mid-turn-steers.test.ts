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

function createRunner(
  createChatCompletion: ReturnType<typeof vi.fn>,
  invokeTool: ReturnType<typeof vi.fn>,
  toolNames: string[] = ["memory.search"],
) {
  return new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => createToolCatalog(toolNames),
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
    retrievalMode: "standard",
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
    // The steer may refer to the answer it interrupted, so that answer comes right before it.
    const steerIndex = sentMessages[1]!.findIndex((message) => message.content === STEER_MESSAGE.content);
    expect(sentMessages[1]![steerIndex - 1]).toEqual({
      role: "assistant",
      content: "The coast is about 5 miles away.",
    });
    expect(sentMessages[1]!.filter((message) => message.role === "assistant")).toHaveLength(1);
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

  it("keeps a steer the model already saw in the fallback synthesis pass", async () => {
    const steers = createSteerQueue();
    const { createChatCompletion, sentMessages } = createScriptedCompletion([
      () => memorySearchCompletion(1, "distance to the coast"),
      // An empty answer after tool evidence sends the turn to the fallback synthesis pass.
      () => textCompletion(""),
      () => textCompletion("The coast is about 8 km away."),
    ]);
    const invokeTool = vi.fn(async () => {
      steers.enqueue("use metric units");
      return MEMORY_SEARCH_RESULT;
    });

    const result = await createRunner(createChatCompletion, invokeTool).run(
      turnInput("sess-steer-fallback-synthesis", steers.drainSteers),
    );

    expect(sentMessages[1]).toContainEqual(STEER_MESSAGE);
    const synthesisCall = sentMessages.find((messages) =>
      messages.some((message) => String(message.content ?? "").includes("final response synthesizer")),
    );
    expect(synthesisCall).toBeDefined();
    // The fallback pass rebuilds its messages; the steer follows the original request, like a clarification reply.
    expect(synthesisCall!.at(-1)).toEqual(STEER_MESSAGE);
    expect(steers.recorded).toEqual(["use metric units"]);
    expect(result.assistantContent).toContain("8 km");
  });

  it("keeps a steer sent before the runner started in the fallback synthesis pass", async () => {
    const { createChatCompletion, sentMessages } = createScriptedCompletion([
      () => memorySearchCompletion(1, "distance to the coast"),
      () => textCompletion(""),
      () => textCompletion("The coast is about 8 km away."),
    ]);
    const base = turnInput("sess-startup-steer-fallback", createSteerQueue().drainSteers);
    // The stream service drains steers queued before the runner starts into the history.
    const input: ChatTurnAgentRunnerInput = {
      ...base,
      historyMessages: [...base.historyMessages, STEER_MESSAGE],
      startupSteerMessages: [STEER_MESSAGE],
    };

    const result = await createRunner(
      createChatCompletion,
      vi.fn(async () => MEMORY_SEARCH_RESULT),
    ).run(input);

    const steerCount = (messages: Array<Record<string, unknown>>) =>
      messages.filter((message) => message.content === STEER_MESSAGE.content).length;
    expect(steerCount(sentMessages[0]!)).toBe(1);
    const synthesisCall = sentMessages.find((messages) =>
      messages.some((message) => String(message.content ?? "").includes("final response synthesizer")),
    );
    expect(synthesisCall).toBeDefined();
    expect(synthesisCall!.at(-1)).toEqual(STEER_MESSAGE);
    expect(steerCount(synthesisCall!)).toBe(1);
    expect(result.assistantContent).toContain("8 km");
  });

  it("keeps a final-answer steer in the Prompt Lab required-tool retry once the time reserve is spent", async () => {
    const content = [
      "## Prompt Lab Run Contract",
      "- Mode: chat",
      "- Tool tier: explicit-tools",
      "- This is an explicit-tools evaluation. Use the tools requested in the prompt.",
      "- Required named tools: `time.now`",
      "",
      "## User Task",
      "How far is the coast from here?",
    ].join("\n");
    const steers = createSteerQueue();
    const realNow = Date.now.bind(Date);
    let clockSkewMs = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockSkewMs);
    try {
      const { createChatCompletion, sentMessages } = createScriptedCompletion([
        () => {
          steers.enqueue("use metric units");
          // Web mode "off" gives a 120 s turn with a 7 s synthesis reserve: leave about 5 s.
          clockSkewMs = 115_000;
          return textCompletion("The coast is about 5 miles away.");
        },
        () => textCompletion("The coast is about 8 km away."),
      ]);

      const result = await createRunner(createChatCompletion, vi.fn(), ["time.now"]).run({
        ...turnInput("sess-steer-required-tool-retry", steers.drainSteers),
        content,
        historyMessages: [{ role: "user", content }],
      });

      // Loop budget is left, so only the spent time reserve keeps the steer from its own extra call.
      expect(result.turnTrace.routing.executionBudget?.maxToolLoops).toBeGreaterThan(2);
      expect(createChatCompletion).toHaveBeenCalledTimes(2);
      expect(sentMessages[0]).not.toContainEqual(STEER_MESSAGE);
      expect(
        sentMessages[1]!.some((message) => String(message.content ?? "").includes("Prompt Lab compliance check")),
      ).toBe(true);
      expect(sentMessages[1]).toContainEqual(STEER_MESSAGE);
      // The retry replaces the unverified answer, so it keeps its own shape: no answer is re-added.
      expect(sentMessages[1]!.some((message) => message.role === "assistant")).toBe(false);
      expect(steers.recorded).toEqual(["use metric units"]);
    } finally {
      nowSpy.mockRestore();
    }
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
