import { afterEach, describe, expect, it } from "vitest";
import type { ChatCompletionReasoningEffort, ChatCompletionRequest, LlmApiStyle } from "@goatcitadel/contracts";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "../test/fake-openai-server.js";
import { createOpenAiCompatibleLlmService } from "../test/llm-fixtures.js";
import { BackgroundReviewService } from "./background-review-service.js";
import { preferredTemperature } from "./llm-preferred-temperature.js";
import type { LlmService } from "./llm-service.js";

const FACT = { kind: "preference", content: "Prefers concise answers", confidence: 0.9 };
const ANSWER = JSON.stringify({ facts: [FACT] });
const messages: ChatCompletionRequest["messages"] = [{ role: "user", content: "hello" }];

describe.each([
  { route: "chat completions", apiStyle: "openai-chat-completions", path: "/v1/chat/completions" },
  { route: "responses", apiStyle: "openai-responses", path: "/v1/responses" },
] as const)("a temperature on OpenAI's $route route", ({ apiStyle, path }) => {
  let server: FakeOpenAiServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  const sent = () => server?.requests.map((request) => ({ path: request.path, temperature: temperatureOf(request) }));

  it.each(["gpt-5-mini", "gpt-5.6", "gpt-6-sol"])(
    "is left out of GoatCitadel's own call to %s, which refuses one while it thinks",
    async (model) => {
      server = await startOpenAi({ refusesTemperature: true });
      const facts = await learnFacts(openAi(server, apiStyle, model), { providerId: "openai", model, apiStyle });
      expect(sent()).toEqual([{ path, temperature: undefined }]);
      expect(facts).toEqual([FACT]);
    },
  );

  it.each<{ model: string; effort?: ChatCompletionReasoningEffort; temperature: number | undefined }>([
    { model: "gpt-5.4", temperature: 0.1 },
    { model: "gpt-5.4", effort: "none", temperature: 0.1 },
    { model: "gpt-5.4", effort: "low", temperature: undefined },
    { model: "gpt-5.2", effort: "high", temperature: undefined },
    { model: "gpt-5.6", effort: "none", temperature: 0.1 },
    { model: "gpt-5.6", effort: "low", temperature: undefined },
  ])("goes to $model at effort $effort as $temperature when GoatCitadel prefers 0.1", async (expected) => {
    server = await startOpenAi({ refusesTemperature: false });
    const { model, effort, temperature } = expected;
    const request = { model, messages, ...preferredTemperature(0.1), ...(effort ? { reasoning: { effort } } : {}) };
    await openAi(server, apiStyle, model).chatCompletions(request);
    await readAll(openAi(server, apiStyle, model).chatCompletionsStream(request));
    expect(sent()).toEqual([
      { path, temperature },
      { path, temperature },
    ]);
  });

  it("is still refused when a person set it for a model that takes none", async () => {
    server = await startOpenAi({ refusesTemperature: true });
    await expect(
      openAi(server, apiStyle, "gpt-5-mini").chatCompletions({ messages, temperature: 0.1 }),
    ).rejects.toThrow("Older OpenAI GPT-5 family models do not support temperature/top_p");
    await expect(
      openAi(server, apiStyle, "gpt-5.4").chatCompletions({ messages, temperature: 0.1, reasoning: { effort: "low" } }),
    ).rejects.toThrow("only support temperature/top_p when reasoning effort is set to none");
    expect(sent()).toEqual([]);
  });

  it("still reaches OpenAI when a person set it and only OpenAI can refuse it", async () => {
    server = await startOpenAi({ refusesTemperature: true });
    await expect(openAi(server, apiStyle, "gpt-5.6").chatCompletions({ messages, temperature: 0.1 })).rejects.toThrow(
      "Unsupported parameter: 'temperature'",
    );
    expect(sent()).toEqual([{ path, temperature: 0.1 }]);
  });
});

describe("a temperature on Moonshot's own API", () => {
  const moonshotRoute = { providerId: "moonshot", apiStyle: "openai-chat-completions" } as const;
  let server: FakeOpenAiServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it.each(["kimi-k2.6", "kimi-k3"])(
    "is left out of GoatCitadel's own call to %s, which refuses every value but its fixed one",
    async (model) => {
      server = await startOpenAi({ refusesTemperature: true });
      const facts = await learnFacts(moonshot(server, model), { ...moonshotRoute, model });
      expect(server.requests.map(temperatureOf)).toEqual([undefined]);
      expect(facts).toEqual([FACT]);
    },
  );

  it("goes out as it is when a person set it, or when the model is another provider's", async () => {
    server = await startOpenAi({ refusesTemperature: false });
    await moonshot(server, "kimi-k2.6").chatCompletions({ messages, temperature: 0.1 });
    const elsewhere = createOpenAiCompatibleLlmService(server.baseUrl, { providerId: "my-server", model: "kimi-k2.6" });
    await elsewhere.chatCompletions({ messages, ...preferredTemperature(0.1) });
    expect(server.requests.map(temperatureOf)).toEqual([0.1, 0.1]);
  });
});

function moonshot(server: FakeOpenAiServer, model: string): LlmService {
  return createOpenAiCompatibleLlmService(server.baseUrl, {
    providerId: "moonshot",
    model,
    env: { MOONSHOT_API_KEY: "test-key" },
    apiKeyEnv: "MOONSHOT_API_KEY",
  });
}

function openAi(server: FakeOpenAiServer, apiStyle: LlmApiStyle, model: string): LlmService {
  return createOpenAiCompatibleLlmService(server.baseUrl, {
    providerId: "openai",
    model,
    env: { OPENAI_API_KEY: "test-key" },
    apiKeyEnv: "OPENAI_API_KEY",
    provider: { apiStyle },
  });
}

/** One of GoatCitadel's own calls, made the way its service makes it. */
function learnFacts(llm: LlmService, route: { providerId: string; model: string; apiStyle: LlmApiStyle }) {
  return new BackgroundReviewService({
    createChatCompletion: (request, attribution) => llm.chatCompletions(request, attribution),
    resolveModelRoute: async () => route,
  }).extractMemoryFacts("User: Please keep it short.");
}

function startOpenAi(input: { refusesTemperature: boolean }): Promise<FakeOpenAiServer> {
  return startFakeOpenAiCompatibleServer((request) => {
    if (input.refusesTemperature && temperatureOf(request) !== undefined) {
      const message = "Unsupported parameter: 'temperature' is not supported with this model.";
      return { status: 400, body: { error: { type: "invalid_request_error", message } } };
    }
    const streamed = (request.body as { stream?: boolean }).stream === true;
    if (request.path === "/v1/responses") {
      const response = {
        id: "resp_fake",
        object: "response",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: ANSWER }] }],
      };
      return streamed
        ? { sseFrames: [JSON.stringify({ type: "response.completed", response }), "[DONE]"] }
        : { body: response };
    }
    const choice = { index: 0, finish_reason: "stop" };
    return streamed
      ? { sseFrames: [JSON.stringify({ id: "chat", choices: [{ ...choice, delta: { content: ANSWER } }] }), "[DONE]"] }
      : { body: { id: "chat", choices: [{ ...choice, message: { role: "assistant", content: ANSWER } }] } };
  });
}

function temperatureOf(request: { body: unknown }): unknown {
  return (request.body as { temperature?: unknown }).temperature;
}

async function readAll(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream);
}
