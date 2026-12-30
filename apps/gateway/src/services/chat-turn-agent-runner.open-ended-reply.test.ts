import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionRequest, ChatCompletionResponse } from "@goatcitadel/contracts";
import { ChatTurnAgentRunner, type ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { createMockStorage } from "./chat-turn-agent-runner-test-fixtures.js";
import { isOpenEndedReply } from "./chat-open-ended-reply.js";

function turnInput(overrides: Partial<ChatTurnAgentRunnerInput> = {}): ChatTurnAgentRunnerInput {
  return {
    sessionId: "session",
    turnId: "turn",
    userMessageId: "user",
    content: "Explain event loops in detail.",
    mode: "chat",
    providerId: "llamacpp",
    model: "Qwen4-35B-A3B",
    webMode: "auto",
    memoryMode: "off",
    thinkingLevel: "off",
    toolAutonomy: "safe_auto",
    retrievalMode: "standard",
    historyMessages: [{ role: "user", content: "Explain event loops in detail." }],
    ...overrides,
  };
}

const answer = (content: string, finishReason = "stop"): ChatCompletionResponse => ({
  model: "model",
  choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content } }],
});

afterEach(() => vi.restoreAllMocks());

describe("Chat replies without a size limit", () => {
  it.each(["llamacpp", "openai"])("sends no size limit to %s", async (providerId) => {
    const createChatCompletion = vi.fn(async (_request: ChatCompletionRequest) => answer("A direct answer."));
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [],
      invokeTool: vi.fn(),
      createChatCompletion,
    });
    const result = await runner.run(turnInput({ providerId }));
    const request = createChatCompletion.mock.calls[0]![0];
    expect(request.max_tokens).toBeUndefined();
    expect(isOpenEndedReply(request)).toBe(true);
    expect(result.turnTrace.routing.executionBudget).not.toHaveProperty("maxTokens");
  });

  it("does not count the time a model spends writing against the reply", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let calls = 0;
    async function* stream(): AsyncGenerator<Record<string, unknown>> {
      calls += 1;
      // Ten minutes of thinking without a visible word, then the nudged answer.
      now += 600_000;
      if (calls === 1) yield { choices: [{ delta: { reasoning_content: "Thinking." }, finish_reason: "stop" }] };
      else yield { choices: [{ delta: { content: "The full answer." }, finish_reason: "stop" }] };
    }
    const createChatCompletionStream = vi.fn(async (_request: ChatCompletionRequest) => stream());
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [],
      invokeTool: vi.fn(),
      createChatCompletion: vi.fn(async () => answer("unused")),
      createChatCompletionStream,
    });
    const result = await runner.run(turnInput());
    expect(createChatCompletionStream).toHaveBeenCalledTimes(2);
    expect(result.assistantContent).toBe("The full answer.");
    expect(result.turnTrace.status).toBe("completed");
  });

  it("repairs a local model's cut-off answer without a word or size limit", async () => {
    const createChatCompletion = vi
      .fn<(request: ChatCompletionRequest) => Promise<ChatCompletionResponse>>()
      .mockResolvedValueOnce(answer("An event loop waits for work and then", "length"))
      .mockResolvedValue(answer("An event loop waits for work and then runs each callback in turn."));
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [],
      invokeTool: vi.fn(),
      createChatCompletion,
    });
    await runner.run(turnInput());
    const repair = createChatCompletion.mock.calls.at(-1)![0];
    expect(createChatCompletion.mock.calls.length).toBeGreaterThan(1);
    expect(repair.max_tokens).toBeUndefined();
    expect(isOpenEndedReply(repair)).toBe(true);
    expect(JSON.stringify(repair.messages)).not.toContain("180 words");
  });

  it("keeps the size of a local model's repaired answer in Prompt Lab", async () => {
    const createChatCompletion = vi
      .fn<(request: ChatCompletionRequest) => Promise<ChatCompletionResponse>>()
      .mockResolvedValueOnce(answer("An event loop waits for work and then", "length"))
      .mockResolvedValue(answer("An event loop waits for work and then runs each callback in turn."));
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [],
      invokeTool: vi.fn(),
      createChatCompletion,
    });
    await runner.run(turnInput({ normalizationProfile: "prompt_pack_harness" }));
    const repair = createChatCompletion.mock.calls.find(([request]) =>
      JSON.stringify(request.messages).includes("You are repairing a partially completed assistant answer."),
    )![0];
    expect(repair.max_tokens).toBe(520);
    expect(isOpenEndedReply(repair)).toBe(false);
    expect(JSON.stringify(repair.messages)).toContain("180 words");
  });

  it("lets a slow model finish its repaired answer by streaming it", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const whole = "An event loop waits for work and then runs each callback in turn.";
    const requests: ChatCompletionRequest[] = [];
    async function* stream(request: ChatCompletionRequest): AsyncGenerator<Record<string, unknown>> {
      requests.push(request);
      const first = requests.length === 1;
      yield { choices: [{ delta: { content: first ? "An event loop waits for work and then" : whole } }] };
      now += 900_000;
      yield { choices: [{ delta: {}, finish_reason: first ? "length" : "stop" }] };
    }
    const createChatCompletion = vi.fn(async () => {
      // What the transport does to a call that isn't streamed and takes this long.
      throw new Error("request timed out");
    });
    const runner = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [],
      invokeTool: vi.fn(),
      createChatCompletion,
      createChatCompletionStream: vi.fn(async (request: ChatCompletionRequest) => stream(request)),
    });
    const result = await runner.run(turnInput());
    expect(createChatCompletion).not.toHaveBeenCalled();
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.at(-1)!.stream).toBe(true);
    expect(result.assistantContent).toContain("runs each callback in turn.");
  });
});
