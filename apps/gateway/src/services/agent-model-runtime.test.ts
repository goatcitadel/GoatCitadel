import type { AgentModel, ChatSessionPrefsPatch, ChatSessionPrefsRecord } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import {
  describeAgentModelProblems,
  describeWorkerModels,
  fitThinkingLevel,
  planWorkerRoute,
  withAgentModel,
  withCheckedProviders,
} from "./agent-model-runtime.js";

type Llm = Parameters<typeof withAgentModel>[0]["llm"];

const provider = (providerId: string, baseUrl: string, hasApiKey = true) => ({
  providerId,
  label: providerId,
  baseUrl,
  hasApiKey,
});
const llm = {
  getRuntimeConfig: () => ({
    activeProviderId: "cloud",
    activeModel: "big",
    defaultThinkingLevel: "standard",
    providers: [
      provider("cloud", "https://api.example.com/v1"),
      provider("other", "https://other.example.com/v1"),
      provider("keyless", "https://keyless.example.com/v1", false),
      provider("local", "http://127.0.0.1:11434/v1", false),
    ],
  }),
  // "small" can think at one level only, "plain" not at all, "always" can't stop, and nothing is known about the others.
  getDispatchReasoningEfforts: (_provider: string, model: string) =>
    ({ small: ["none", "low"], plain: ["none"], always: ["low", "medium"] })[model],
  getCachedModelAvailability: (_provider: string, model: string) => (model === "gone" ? "unavailable" : "available"),
} as unknown as Llm;

const chat = {
  providerId: "cloud",
  model: "big",
  thinkingLevel: "standard",
  providerFallbacks: [],
} as unknown as ChatSessionPrefsRecord;
const agent: AgentModel = { providerId: "other", model: "careful", thinkingLevel: "deep" };
const backup = [{ providerId: "cloud", model: "big", allowLocalToCloud: false }];

describe("choosing an agent in a chat", () => {
  const pick = (next?: AgentModel, more: Partial<Parameters<typeof withAgentModel>[0]> = {}) =>
    withAgentModel({ patch: { agentId: "a" }, chat, next, llm, ...more });

  it("makes the agent's model, thinking and backups the chat's own", () => {
    expect(pick({ ...agent, fallbacks: backup })).toEqual({
      agentId: "a",
      providerId: "other",
      model: "careful",
      thinkingLevel: "deep",
      providerFallbacks: backup,
    });
  });

  it("changes nothing for an agent without a model of its own", () => {
    expect(pick()).toEqual({ agentId: "a" });
  });

  it("keeps the model named in the same change", () => {
    const patch: ChatSessionPrefsPatch = { agentId: "a", providerId: "cloud", model: "named", thinkingLevel: "off" };
    expect(pick({ ...agent, fallbacks: backup }, { patch })).toEqual(patch);
  });

  it("goes back to the usual model when the chat leaves the agent, unless another was chosen since", () => {
    const patch = { agentId: null };
    const using = { ...chat, ...agent, providerFallbacks: backup } as ChatSessionPrefsRecord;
    const previous = { ...agent, fallbacks: backup };
    expect(withAgentModel({ patch, chat: using, previous, llm })).toEqual({
      agentId: null,
      providerId: "cloud",
      model: "big",
      thinkingLevel: "standard",
      providerFallbacks: [],
    });
    const chosenSince = { ...using, model: "mine", thinkingLevel: "minimal", providerFallbacks: [] } as never;
    expect(withAgentModel({ patch, chat: chosenSince, previous, llm })).toEqual(patch);
  });

  it("clears the agent's model when there is no usual one", () => {
    const unset = {
      ...llm,
      getRuntimeConfig: () => ({ ...llm.getRuntimeConfig(), activeProviderId: "", activeModel: "" }),
    };
    const using = { ...chat, ...agent } as ChatSessionPrefsRecord;
    const left = withAgentModel({ patch: { agentId: null }, chat: using, previous: agent, llm: unset as Llm });
    expect(left).toMatchObject({ providerId: "", model: "" });
  });

  it("fits an agent's level to the usual model when the chat names none", () => {
    const small = { ...llm, getRuntimeConfig: () => ({ ...llm.getRuntimeConfig(), activeModel: "small" }) } as Llm;
    const unnamed = { ...chat, providerId: undefined, model: undefined };
    const next = { thinkingLevel: "deep" as const };
    expect(withAgentModel({ patch: { agentId: "a" }, chat: unnamed, next, llm: small }).thinkingLevel).toBe("minimal");
  });

  it("asks to connect ChatGPT, not to add a key, when that sign-in is missing", () => {
    const { providers, ...runtime } = llm.getRuntimeConfig();
    const signedOut = { ...provider("codex", "https://chat.example.com", false), authMode: "codex-oauth" };
    const reader = { ...llm, getRuntimeConfig: () => ({ ...runtime, providers: [...providers, signedOut] }) } as Llm;
    expect(() => pick({ providerId: "codex", model: "x" }, { llm: reader })).toThrow(/Connect ChatGPT/);
  });

  it("goes back from a level the model had to lower", () => {
    const previous = { providerId: "other", model: "small", thinkingLevel: "deep" as const };
    const using = { ...chat, ...previous, thinkingLevel: "minimal" } as ChatSessionPrefsRecord;
    expect(withAgentModel({ patch: { agentId: null }, chat: using, previous, llm })).toMatchObject({
      model: "big",
      thinkingLevel: "standard",
    });
  });

  it("uses the nearest lower thinking level the model has", () => {
    expect(pick({ ...agent, model: "small" }).thinkingLevel).toBe("minimal");
    expect(pick({ providerId: "other", model: "plain" }).thinkingLevel).toBe("off");
    expect(fitThinkingLevel(llm, { providerId: "other", model: "careful" }, "ultra")).toBe("ultra");
  });

  it("thinks as little as the model can when thinking is off", () => {
    const always = { providerId: "other", model: "always" };
    expect(pick({ ...always, thinkingLevel: "off" }).thinkingLevel).toBe("minimal");
    const off = { ...chat, thinkingLevel: "off" } as ChatSessionPrefsRecord;
    expect(withAgentModel({ patch: { agentId: "a" }, chat: off, next: always, llm }).thinkingLevel).toBe("minimal");
    expect(fitThinkingLevel(llm, { providerId: "other", model: "small" }, "off")).toBe("off");
    expect(fitThinkingLevel(llm, { providerId: "other", model: "careful" }, "off")).toBe("off");
  });

  it("fits the agent's level to a model named in the same request", () => {
    const patch = { agentId: "a", providerId: "other", model: "small" };
    const next = { thinkingLevel: "deep" as const };
    expect(withAgentModel({ patch, chat, next, llm }).thinkingLevel).toBe("minimal");
    expect(withAgentModel({ patch: { ...patch, thinkingLevel: "max" }, chat, next, llm }).thinkingLevel).toBe("max");
  });

  it("refuses a model that can't run, but not a local one without a key", () => {
    expect(() => pick({ providerId: "missing", model: "x" })).toThrow(/isn't set up/);
    expect(() => pick({ providerId: "keyless", model: "x" })).toThrow(/keyless is not configured yet. Add an API key/);
    expect(pick({ providerId: "local", model: "x" })).toMatchObject({ providerId: "local", model: "x" });
  });
});

describe("the model a worker is planned with", () => {
  const run = { providerId: "cloud", model: "big" };
  const plan = (more: Partial<Parameters<typeof planWorkerRoute>[0]> = {}) =>
    planWorkerRoute({ llm, roleId: "qa", agent, run, chat, ...more });

  it("is the agent's, or the run's when the agent has none", () => {
    expect(plan()).toEqual({ providerId: "other", model: "careful", own: true });
    expect(plan({ agent: { thinkingLevel: "deep" } })).toEqual(run);
    expect(plan({ agent: undefined })).toEqual(run);
  });

  it("is the run's when the operator chose another model for this work", () => {
    const chosen = { providerId: "cloud", model: "chosen" };
    expect(plan({ run: chosen })).toEqual(chosen);
    expect(plan({ run: { providerId: "cloud", model: "models/big" } }).own).toBe(true);
  });

  it("is the agent's when the run names the default model that the chat leaves unset", async () => {
    const { activeProviderId, activeModel } = llm.getRuntimeConfig();
    const usual = { providerId: activeProviderId, model: activeModel };
    expect(plan({ run: usual, chat: {} }).own).toBe(true);
    expect(plan({ run: {}, chat: {} }).own).toBe(true);
    const other = { ...usual, model: "chosen" };
    expect(plan({ run: other, chat: {} })).toEqual(other);
    const named = await describeWorkerModels(
      llm,
      async () => ({}),
      { ...usual, sessionId: "s" },
      new Map([["qa", { model: agent }]]),
    );
    expect(named).toEqual(["qa on careful"]);
  });

  it("never moves work from a local model to the cloud without the agent's own permission", () => {
    const local = { providerId: "local", model: "home" };
    const here = { run: local, chat: local };
    expect(plan(here)).toEqual(local);
    expect(plan({ ...here, agent: { ...agent, allowLocalToCloud: true } }).own).toBe(true);
    expect(plan({ ...here, agent: { providerId: "local", model: "other-home" } }).own).toBe(true);
    // It would not have run there, so a missing key doesn't stop the work.
    expect(plan({ ...here, agent: { providerId: "keyless", model: "x" } })).toEqual(local);
  });

  it("is refused by name when it can't run", () => {
    expect(() => plan({ agent: { providerId: "missing", model: "x" } })).toThrow(/The qa agent's model can't run/);
  });
});

it("finds a key that only the key store has", async () => {
  let looked = false;
  const stored = {
    ...llm,
    ensureKnownKeychainPresence: async () => void (looked = true),
    getRuntimeConfig: (options?: { includeKnownKeychainPresence?: boolean }) => ({
      activeProviderId: "cloud",
      providers: [
        provider("stored", "https://s.example.com", looked && Boolean(options?.includeKnownKeychainPresence)),
      ],
    }),
  } as unknown as Llm;
  const model = { providerId: "stored", model: "x" };
  expect(describeAgentModelProblems(stored, model)).toHaveLength(1);
  expect(describeAgentModelProblems(await withCheckedProviders(stored, [model]), model)).toEqual([]);
  expect(await withCheckedProviders(stored, [undefined, { thinkingLevel: "deep" }])).toBe(stored);
});

it("says what a saved model can't do now", () => {
  expect(describeAgentModelProblems(llm, { ...agent, fallbacks: backup })).toEqual([]);
  expect(
    describeAgentModelProblems(llm, {
      providerId: "other",
      model: "small",
      thinkingLevel: "deep",
      fallbacks: [
        { providerId: "keyless", model: "x", allowLocalToCloud: false },
        { providerId: "cloud", model: "gone", allowLocalToCloud: false },
      ],
    }),
  ).toEqual([
    expect.stringMatching(/backup model "x" can't run/),
    expect.stringMatching(/"gone" isn't in its provider's model list/),
    expect.stringMatching(/has no deep thinking. It uses minimal/),
  ]);
});
