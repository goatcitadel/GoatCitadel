import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ValidationError } from "@goatcitadel/contracts";
import { startFakeOpenAiCompatibleServer } from "../../test/fake-openai-server.js";
import { createOpenAiCompatibleLlmService } from "../../test/llm-fixtures.js";
import { DailySpendingLimitError } from "../daily-spending-limit.js";
import { LlmDispatchGuardRejectedError } from "../llm-dispatch-guard.js";
import { createModelDesk, held, piece, ward } from "./skill-test.test-support.js";

/** The clock Undici times requests with. */
const undiciClock = createRequire(import.meta.url)("undici/lib/util/timers.js") as { tick(delayMs?: number): void };
const DAY_MS = 24 * 60 * 60_000;

const messages = [
  { role: "system" as const, content: "Follow the skill." },
  { role: "user" as const, content: "Summarize it" },
];

function desk() {
  const models = createModelDesk();
  const service = models.createModel();
  const ask = async (signal = new AbortController().signal, choice = {}) =>
    await service.ask(await service.choose("workspace", choice), {
      workspaceId: "workspace",
      operationId: "skill-test:run-1:test-1",
      utilityKind: "skill_test",
      messages,
      signal,
    });
  return { ...models, service, ask };
}

/** Asks a provider over a real connection. It sends these frames as its answer. */
async function askProvider(frames: () => AsyncIterable<string>, signal = new AbortController().signal) {
  const server = await startFakeOpenAiCompatibleServer(() => ({ sseFrames: frames() }));
  onTestFinished(() => server.close());
  const service = createModelDesk().createModel(createOpenAiCompatibleLlmService(server.baseUrl));
  const answer = service.ask(
    { providerId: "fake-openai", model: "fake-chat" },
    { workspaceId: "workspace", operationId: "skill-test:run-1:test-1", utilityKind: "skill_test", messages, signal },
  );
  return { server, answer };
}

/** An answer that has begun, and goes on when it is told to. */
async function openedAnswer(signal?: AbortSignal) {
  const finished = held();
  const { server, answer } = await askProvider(async function* () {
    yield JSON.stringify(piece("At "));
    await finished.promise;
    yield JSON.stringify(piece("last.", "stop"));
    yield "[DONE]";
  }, signal);
  onTestFinished(finished.release);
  await vi.waitFor(() => expect(server.requests).toHaveLength(1));
  await wait(50);
  return { answer, finish: finished.release };
}

async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ValidationError);
  return (error as Error).message;
}

describe("the model a skill's test asks", () => {
  it("is the one a new chat uses", async () => {
    const { service } = desk();
    expect(await service.choose("workspace", {})).toMatchObject({ providerId: "cloud", model: "cloud-large" });
  });

  it("is another one when the person picks it", async () => {
    const { service } = desk();
    const picked = await service.choose("workspace", { providerId: "other", model: "other-medium" });
    expect(picked).toMatchObject({ providerId: "other", model: "other-medium", contextWindow: 200_000 });
    expect(picked.note).toBeUndefined();
  });

  it("is refused in Chat's words when no provider is set up", async () => {
    const { service, state } = desk();
    state.providers[0]!.hasApiKey = false;
    expect(await refusal(service.choose("workspace", {}))).toBe(
      "Cloud Models is not configured yet. Add an API key before using it.",
    );
  });

  it("is refused when a rule blocks its provider", async () => {
    const { service, state } = desk();
    state.wards = [ward("model.chat.cloud", "deny")];
    expect(await refusal(service.choose("workspace", {}))).toBe("A Citadel Ward denies chat with this model provider.");
    await expect(service.choose("workspace", { providerId: "other" })).resolves.toMatchObject({ providerId: "other" });
  });

  it("moves to this computer when a rule keeps chats there, and says so", async () => {
    const { service, state } = desk();
    state.wards = [ward("model.chat.*", "route_local")];
    const moved = await service.choose("workspace", {});
    expect(moved).toMatchObject({ providerId: "ollama", model: "llama3.2" });
    expect(moved.note).toBe("A Citadel Ward keeps this chat on a local model, so it routes to Ollama (llama3.2).");
  });

  it("is refused when a rule keeps chats on this computer and no model runs there", async () => {
    const { service, state } = desk();
    state.wards = [ward("model.chat.*", "route_local")];
    state.providers = state.providers.slice(0, 2);
    expect(await refusal(service.choose("workspace", {}))).toBe(
      "A Citadel Ward requires this chat to stay on a local model, and no local model route is available.",
    );
  });

  it("is refused when the call itself would leave this computer", async () => {
    const { createModel, llm, state } = desk();
    state.wards = [ward("model.chat.*", "route_local")];
    const service = createModel({ ...llm, admitsDispatchWard: async () => false });
    expect(await refusal(service.choose("workspace", {}))).toBe(
      "A Citadel Ward requires this chat to stay on a local model, and no local model route is available.",
    );
  });

  it("is refused when the spending limit for chats is reached", async () => {
    const { service, state } = desk();
    state.spendingStop = "Today's spending limit is reached: $5.00 of $5.00 used.";
    expect(await refusal(service.choose("workspace", {}))).toBe(state.spendingStop);
  });
});

describe("one call to it", () => {
  it("goes out without tools or memory, under its own name", async () => {
    const { ask, asked } = desk();
    await ask();
    expect(asked).toHaveLength(1);
    const { raw, attribution } = asked[0]!;
    expect(raw).toMatchObject({ providerId: "cloud", model: "cloud-large", messages, stream: true });
    expect(raw.memory).toEqual({ enabled: false, mode: "off" });
    expect(raw).not.toHaveProperty("tools");
    expect(attribution).toMatchObject({
      callKind: "utility",
      utilityKind: "skill_test",
      operationId: "skill-test:run-1:test-1",
      workspaceId: "workspace",
      requestedProviderId: "cloud",
      requestedModelId: "cloud-large",
      wardActions: ["model.chat.cloud"],
    });
  });

  it("keeps the rules that chose its model, so that they hold for every request", async () => {
    const { ask, asked, state } = desk();
    state.wards = [ward("model.chat.cloud", "route_local")];
    await ask();
    expect(asked[0]!.attribution).toMatchObject({
      requestedProviderId: "ollama",
      wardActions: ["model.chat.cloud", "model.chat.ollama"],
    });
  });

  it("isn't sent again when a rule has come to block its provider meanwhile", async () => {
    const models = createModelDesk();
    const server = await startFakeOpenAiCompatibleServer(() => {
      models.state.wards = [ward("model.chat.fake-openai", "deny")];
      return { status: 400, body: { error: { message: "Range of max_tokens should be [1, 2048]" } } };
    });
    onTestFinished(() => server.close());
    const llm = createOpenAiCompatibleLlmService(server.baseUrl);
    llm.setDispatchWardGuard(models.guard);
    // With a known size the service asks once more for a shorter answer.
    vi.spyOn(llm, "getModelContextWindow").mockReturnValue(200_000);
    vi.spyOn(llm, "getModelOutputTokenLimit").mockReturnValue(64_000);
    const service = models.createModel(llm);
    const answer = await service.ask(await service.choose("workspace", {}), {
      workspaceId: "workspace",
      operationId: "skill-test:run-1:test-1",
      utilityKind: "skill_test",
      messages,
      signal: new AbortController().signal,
    });
    expect(answer).toMatchObject({ failure: "A Citadel Ward denies chat with this model provider." });
    expect(server.requests).toHaveLength(1);
  });

  it("thinks as much as a new chat, when the model can", async () => {
    const { ask, asked, state } = desk();
    await ask();
    expect(asked[0]!.raw.reasoning).toEqual({ effort: "medium" });
    state.efforts = ["none"];
    await ask();
    expect(asked[1]!.raw).not.toHaveProperty("reasoning");
  });

  it("may be as long as the model allows", async () => {
    const { ask, asked, state } = desk();
    await ask();
    expect(asked[0]!.raw.max_tokens).toBe(64_000);
    state.outputLimit = undefined;
    await ask();
    expect(asked[1]!.raw).not.toHaveProperty("max_tokens");
    // A limit as large as all the model can hold leaves no room for the question.
    state.outputLimit = state.contextWindow;
    await ask();
    expect(asked[2]!.raw).not.toHaveProperty("max_tokens");
  });

  it("may take as long as the model needs, even when the provider opens its answer at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const { answer, finish } = await openedAnswer();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    // Undici starts a new timer on its first tick and lets it run out on a later one.
    undiciClock.tick();
    undiciClock.tick(DAY_MS);
    await wait(50);
    finish();
    expect(await answer).toMatchObject({ text: "At last." });
  });

  it("gives the whole answer without the model's thoughts, with its time and cost", async () => {
    const { ask, state } = desk();
    state.answer = () => [
      { choices: [{ index: 0, delta: { reasoning_content: "A list, then." } }] },
      piece("<thi"),
      piece("nk>What do they"),
      piece(" want?</think>\nHere are the "),
      piece("breaking changes."),
      piece("", "stop"),
      { choices: [], usage: { completion_tokens: 9 } },
    ];
    const answer = await ask();
    expect(answer).toMatchObject({ text: "Here are the breaking changes.", cutOff: false, costUsd: 0.002 });
    expect(answer.durationMs).toBeGreaterThanOrEqual(0);
  });

  it.each([undefined, 0])("leaves the cost out when it is recorded as %s", async (costUsd) => {
    const { ask, state } = desk();
    state.costUsd = costUsd;
    expect(await ask()).not.toHaveProperty("costUsd");
  });

  it("says when the model stopped early", async () => {
    const { ask, state } = desk();
    state.answer = () => [piece("Breaking "), piece("ch", "length")];
    expect(await ask()).toMatchObject({ text: "Breaking ch", cutOff: true });
  });

  it.each<[string, (string | Error)[], string]>([
    [
      "breaks with its connection",
      [new Error("gone")],
      "The call to this model failed. Try again, or pick another model.",
    ],
    ["just ends", [], "The call to this model failed. Try again, or pick another model."],
    [
      "is done without saying why",
      ["[DONE]"],
      "The model stopped before its answer was complete. Try again, or pick another model.",
    ],
    [
      "is held back by a filter",
      [JSON.stringify(piece("", "content_filter")), "[DONE]"],
      "The model stopped before its answer was complete. Try again, or pick another model.",
    ],
    [
      "turns into an error",
      [JSON.stringify({ error: { message: "Too many requests at 10.0.0.4" } }), "[DONE]"],
      "The model provider is limiting how often it takes requests. Try again later, or pick another model.",
    ],
  ])("never takes a part for the whole answer: it %s", async (_what, rest, failure) => {
    const { answer } = await askProvider(async function* () {
      yield JSON.stringify(piece("Breaking changes: none"));
      await wait(50);
      for (const frame of rest) {
        if (frame instanceof Error) throw frame;
        yield frame;
      }
    });
    expect(await answer).toEqual({ failure, durationMs: expect.any(Number) });
  });

  it.each([
    [
      "HTTP 401 (401): bad key sk-secret",
      "The model provider needs you to sign in again. Check it in Settings › Models.",
    ],
    [
      "HTTP 429 (429): slow down",
      "The model provider is limiting how often it takes requests. Try again later, or pick another model.",
    ],
    [
      "This model's maximum context length is 8192 tokens",
      "This is more than the model can read at once. Pick a model that reads more.",
    ],
    ["Something odd at 10.0.0.4", "The call to this model failed. Try again, or pick another model."],
  ])("puts a failed call in plain words: %s", async (cause, words) => {
    const { ask, state } = desk();
    state.answer = () => {
      throw new Error(cause);
    };
    expect(await ask()).toMatchObject({ failure: words });
  });

  it("passes on what the spending limit says when it stops the call", async () => {
    const { ask, state } = desk();
    state.answer = () => {
      throw new LlmDispatchGuardRejectedError(new DailySpendingLimitError("Today's spending limit is reached."));
    };
    expect(await ask()).toMatchObject({ failure: "Today's spending limit is reached." });
  });

  it("ends at once when it is stopped", async () => {
    const { ask, state } = desk();
    state.answer = () => held<string>().promise;
    const stop = new AbortController();
    const answer = ask(stop.signal);
    stop.abort(new Error("stopped"));
    await expect(answer).rejects.toThrow("stopped");
  });

  it("ends at once when it is stopped in the middle of an answer", async () => {
    const stop = new AbortController();
    const { answer } = await openedAnswer(stop.signal);
    stop.abort(new Error("stopped"));
    await expect(answer).rejects.toThrow("stopped");
  });
});
