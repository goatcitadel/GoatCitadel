import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ToolAccessEvaluateRequest,
  ToolInvokeResult,
} from "@goatcitadel/contracts";
import { createDefaultToolRegistry, ToolPolicyEngine } from "@goatcitadel/policy-engine";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import { RESEARCH_CONTINUATION } from "./browser-errands/errand-constants.js";
import { createErrandOriginDeps } from "./browser-errands/errand-origin.js";
import { extendTurnBudgetForBrowserErrand } from "./chat-agent-budget.js";
import { issueChatProviderFallbackAuthorization } from "./chat-provider-fallback-authority.js";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { ChatTurnAgentRunner } from "./chat-turn-agent-runner.js";
import { createMockStorage, namedToolCallCompletion } from "./chat-turn-agent-runner-test-fixtures.js";
import { buildDurableChatTurnResumeContent } from "./durable-execution-service.js";
import type { LlmDispatchGuard } from "./llm-dispatch-guard.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const ERRAND_MODEL_TOOL_NAME = "browser_errand";
const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

function finalResponse(): ChatCompletionResponse {
  return {
    id: "chatcmpl-final",
    object: "chat.completion",
    created: 2,
    model: "glm-5",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Done." } }],
  } as ChatCompletionResponse;
}

function turnInput(overrides: Partial<ChatTurnAgentRunnerInput> & { sessionSuffix: string }): ChatTurnAgentRunnerInput {
  const { sessionSuffix, ...rest } = overrides;
  return {
    sessionId: `sess-errand-${sessionSuffix}`,
    turnId: `turn-errand-${sessionSuffix}`,
    userMessageId: `msg-errand-${sessionSuffix}`,
    content: "Find a USB-C hub under $40 on the shop site and add it to my cart.",
    mode: "chat",
    providerId: "glm",
    model: "glm-5",
    webMode: "auto",
    memoryMode: "off",
    thinkingLevel: "minimal",
    speedMode: "standard",
    normalizationProfile: "live",
    toolAutonomy: "safe_auto",
    historyMessages: [{ role: "user", content: "Find a USB-C hub under $40." }],
    ...rest,
  } as ChatTurnAgentRunnerInput;
}

function buildHarness(enabled: boolean | undefined, deps: object = {}) {
  const completionRequests: ChatCompletionRequest[] = [];
  const createChatCompletion = vi.fn(async (request: ChatCompletionRequest) => {
    completionRequests.push(request);
    return finalResponse();
  });
  const registry = createDefaultToolRegistry();
  const catalog = registry.toCatalog().filter((tool) => ["browser.errand", "memory.read"].includes(tool.toolName));
  const orchestrator = new ChatTurnAgentRunner({
    storage: createMockStorage() as never,
    listToolCatalog: () => catalog,
    createChatCompletion: createChatCompletion as never,
    invokeTool: vi.fn(async () => ({ outcome: "executed", result: {} }) as ToolInvokeResult) as never,
    evaluateToolAccess: () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
    ...(enabled === undefined
      ? {}
      : { toolExposureFlagEnabled: async (flag: string) => flag === "browserErrandsEnabled" && enabled }),
    ...deps,
  } as never);
  return { orchestrator, completionRequests };
}

function exposedToolNames(request: ChatCompletionRequest | undefined): string[] {
  return (request?.tools ?? [])
    .map((tool) => (tool as { function?: { name?: string } }).function?.name)
    .filter((name): name is string => typeof name === "string");
}

describe("ChatTurnAgentRunner browser.errand exposure", () => {
  it("hides browser.errand from the tool schema when the flag is off", async () => {
    for (const [suffix, enabled] of [
      ["off", false],
      ["unwired", undefined],
    ] as const) {
      const harness = buildHarness(enabled);
      await harness.orchestrator.run(turnInput({ sessionSuffix: suffix }));
      const names = exposedToolNames(harness.completionRequests[0]);
      expect(names).not.toContain(ERRAND_MODEL_TOOL_NAME);
    }
  });

  it("offers browser.errand to a capability-profile turn with no web-lookup intent, but not with Web off", async () => {
    const profile = {
      profileId: "profile-errand",
      identity: { workspaceId: "workspace-errand" },
      selection: { tools: [], activatedSkills: [] },
      governance: { policyDecisions: [] },
    } as unknown as ChatTurnAgentRunnerInput["capabilityProfile"];
    const content = "Add the selected item to my cart on the site I'm signed in to.";
    for (const [suffix, webMode, offered] of [
      ["profile-auto", "auto", true],
      ["profile-off", "off", false],
    ] as const) {
      const harness = buildHarness(true);
      const schema = await harness.orchestrator.resolveCapabilityToolSchema(
        turnInput({ sessionSuffix: suffix, content, webMode, capabilityProfile: profile }),
      );
      expect([...schema.canonicalToModel.keys()].includes("browser.errand")).toBe(offered);
    }
  });

  const codex = { providerId: "openai-codex", model: "gpt-6.3-astra" };
  const other = { providerId: "glm", model: "glm-5" };
  it.each([
    {
      answers: "its own model",
      primary: codex,
      fallback: other,
      routes: [codex, codex],
      models: [codex.model, codex.model],
    },
    {
      answers: "its backup model",
      primary: other,
      fallback: codex,
      routes: [codex, other],
      models: [codex.model, undefined],
    },
  ])(
    "starts errands with the model that asked for them when a chat with a backup gets an answer from $answers",
    async (turn) => {
      const storage = createMockStorage();
      const input = turnInput({
        sessionSuffix: `backup-${turn.primary.providerId}`,
        ...turn.primary,
        canonicalDurableRunId: "run-backup",
        canonicalWriteFence: async <T>(work: () => T | Promise<T>): Promise<Awaited<T>> => await work(),
      });
      const { sessionId, turnId } = input;
      const origin = createErrandOriginDeps({ storage: storage as never, readDiscordPairings: async () => [] });
      const models: Array<string | undefined> = [];
      const answers = turn.routes.map((route, index) => ({
        ...namedToolCallCompletion(ERRAND_MODEL_TOOL_NAME, { goal: `Look for lamp ${index}` }),
        routing: { effectiveProviderId: route.providerId, effectiveModel: route.model },
      }));
      const harness = buildHarness(true, {
        storage,
        createChatCompletion: async () => answers.shift() ?? finalResponse(),
        invokeTool: async () => {
          models.push(await origin.turnCodexModel(sessionId, turnId));
          return { outcome: "executed", policyReason: "ok", result: {} };
        },
        authorizeProviderFallback: async () =>
          issueChatProviderFallbackAuthorization({
            sessionId,
            turnId,
            runId: "run-backup",
            primary: turn.primary,
            fallback: turn.fallback,
            allowLocalToCloud: false,
            revalidateBeforeFallback: async () => undefined,
            dispatchGuard: (async () => undefined) as unknown as LlmDispatchGuard,
          }),
      });
      await harness.orchestrator.run(input);
      expect(models).toEqual(turn.models);
    },
  );

  it("offers browser.errand in Chat when the flag is on", async () => {
    const harness = buildHarness(true);
    await harness.orchestrator.run(turnInput({ sessionSuffix: "on" }));
    expect(exposedToolNames(harness.completionRequests[0])).toContain(ERRAND_MODEL_TOOL_NAME);
  });

  it.each([
    ["limited", false, false],
    ["full", true, true],
    ["unset", undefined, true],
  ] as const)("asks the tool policy about a message with %s web access", async (suffix, fullWebAccess, offered) => {
    const engine = new ToolPolicyEngine(
      {
        tools: { allow: ["*"], deny: [], approvalMode: "approve_risky" },
        agents: {},
        sandbox: {
          writeJailRoots: [],
          readOnlyRoots: [],
          networkAllowlist: [],
          riskyShellPatterns: [],
          requireApprovalForRiskyShell: true,
        },
      },
      createSqliteAsyncStorage(storages.open()),
    );
    const harness = buildHarness(true, {
      evaluateToolAccess: (request: ToolAccessEvaluateRequest) => engine.evaluateAccess(request),
    });
    const { turnTrace } = await harness.orchestrator.run(turnInput({ sessionSuffix: suffix, fullWebAccess }));
    expect(exposedToolNames(harness.completionRequests[0]).includes(ERRAND_MODEL_TOOL_NAME)).toBe(offered);
    expect(turnTrace.fullWebAccess).toBe(fullWebAccess);
  });
});

describe("ChatTurnAgentRunner answers about listings", () => {
  const goal = "Compare lamp prices and shipping from US sellers.";
  const offer = {
    subject: "Example Lamp, Black",
    source: "store-a.example",
    seller: "Store A",
    fact: "In stock",
    step: 1,
    observedAt: "2026-01-01T10:00:00Z",
    price: 24.99,
    currency: "$",
  };
  const errandResult = {
    outcome: "done",
    answer: "Store A has it.",
    summary: "Store A has it.",
    research: { version: 1, findings: [offer] },
  };
  const costs = [
    "Listing costs",
    "- Example Lamp, Black · Store A (store-a.example): item $24.99, shipping unknown.",
    "",
    "The pages showed these amounts when they were checked. Other prices and shipping costs in this answer are not confirmed. Tax, delivered totals and costs not listed here are unknown.",
  ].join("\n");

  function settledRun(input: ChatTurnAgentRunnerInput, toolName: string, args: object, result: object) {
    const at = new Date().toISOString();
    return {
      toolRunId: `run-${toolName}`,
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName,
      args,
      status: "executed",
      startedAt: at,
      finishedAt: at,
      result,
    };
  }

  async function answer(
    input: ChatTurnAgentRunnerInput,
    storage: ReturnType<typeof createMockStorage>,
    replies: object[][],
    invokeTool = vi.fn(),
    repaired = finalResponse(),
    deps: object = {},
  ) {
    const requests: ChatCompletionRequest[] = [];
    const runner = new ChatTurnAgentRunner({
      storage,
      listToolCatalog: () =>
        createDefaultToolRegistry()
          .toCatalog()
          .filter((tool) => tool.toolName === "browser.errand"),
      createChatCompletion: async () => repaired,
      createChatCompletionStream: async function* (request: ChatCompletionRequest) {
        requests.push({ ...request, messages: [...request.messages] });
        for (const delta of replies[requests.length - 1] ?? []) yield { choices: [{ index: 0, ...delta }] };
      },
      invokeTool,
      evaluateToolAccess: () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
      toolExposureFlagEnabled: async (flag: string) => flag === "browserErrandsEnabled",
      ...deps,
    } as never);
    const streamed: string[] = [];
    let final = "";
    let status = "";
    for await (const chunk of runner.runStream(input)) {
      if (chunk.type === "delta") streamed.push(chunk.delta);
      if (chunk.type === "message_done") final = chunk.content;
      if (chunk.type === "trace_update") status = chunk.trace.status;
    }
    return { requests, streamed: streamed.join(""), final, status };
  }
  const explained = (request: ChatCompletionRequest | undefined) =>
    request?.messages.filter((message) => String(message.content).includes("a section called Listing costs")).length;

  it("holds a resumed shopping answer until its costs are checked against what the errand saved", async () => {
    const input = turnInput({
      sessionSuffix: "costs",
      content: goal,
      historyMessages: [{ role: "user", content: "My limit for a lamp is $40." }],
    });
    const storage = createMockStorage();
    (storage as { chatToolRuns: { create(row: unknown): void } }).chatToolRuns.create(
      settledRun(input, "browser.errand", { goal, scope: "read_only" }, errandResult),
    );
    const { requests, streamed, final } = await answer(input, storage, [
      [
        { delta: { content: "Store A has it, well under $40.\nShipping is $9." } },
        { delta: { content: "74, so $34.73 in total." }, finish_reason: "stop" },
      ],
    ]);
    expect(final).toBe(
      "Store A has it, well under $40.\nShipping is $9.74 (not confirmed), so $34.73 (not confirmed) in total.\n\n" +
        costs,
    );
    expect(streamed).not.toMatch(/9\.|74/);
    expect(explained(requests[0])).toBe(1);
  });

  it("tells the model about the list of costs once an errand in the same turn saved a price", async () => {
    const input = turnInput({ sessionSuffix: "live-costs", content: "Look around for the example lamp" });
    const invokeTool = vi.fn(async () => ({ outcome: "executed", policyReason: "ok", result: errandResult }));
    const errand = (id: string, task: string) => {
      const call = { name: ERRAND_MODEL_TOOL_NAME, arguments: JSON.stringify({ goal: task }) };
      return {
        delta: { tool_calls: [{ index: 0, id, type: "function", function: call }] },
        finish_reason: "tool_calls",
      };
    };
    const { requests, final } = await answer(
      input,
      createMockStorage(),
      [
        [errand("call-1", goal)],
        [errand("call-2", "Look for a cheaper lamp")],
        [{ delta: { content: "Store A has it for $24.99. Rival has it for $19.95." }, finish_reason: "stop" }],
      ],
      invokeTool as never,
    );
    expect(invokeTool).toHaveBeenCalledTimes(2);
    expect(requests.map(explained)).toEqual([0, 1, 1]);
    expect(final).toBe("Store A has it for $24.99. Rival has it for $19.95 (not confirmed).\n\n" + costs);
  });

  it("checks an answer that was cut off as well", async () => {
    const input = turnInput({ sessionSuffix: "cut-costs", content: goal });
    const storage = createMockStorage();
    (storage as { chatToolRuns: { create(row: unknown): void } }).chatToolRuns.create(
      settledRun(input, "browser.errand", { goal, scope: "read_only" }, errandResult),
    );
    const cutOff = finalResponse();
    cutOff.choices![0] = {
      ...cutOff.choices![0]!,
      finish_reason: "length",
      message: { role: "assistant", content: "Store A has it. Rival has it for $19.95 and also" },
    };
    const { final, status } = await answer(
      input,
      storage,
      [[{ delta: { content: "Store A has it. Rival" }, finish_reason: "length" }]],
      undefined,
      cutOff,
    );
    expect(status).toBe("partial");
    expect(final).toContain("Rival has it for $19.95 (not confirmed) and also");
    expect(final).toContain(costs);
  });

  it("leaves the message of a failed reply as it is", async () => {
    const input = turnInput({ sessionSuffix: "failed-costs", content: goal });
    const storage = createMockStorage();
    (storage as { chatToolRuns: { create(row: unknown): void } }).chatToolRuns.create(
      settledRun(input, "browser.errand", { goal, scope: "read_only" }, errandResult),
    );
    const refuse = async () => {
      throw new Error("The provider refused the request.");
    };
    const { final, status } = await answer(input, storage, [], undefined, undefined, {
      createChatCompletion: refuse,
      createChatCompletionStream: () => ({ [Symbol.asyncIterator]: () => ({ next: refuse }) }),
    });
    expect(status).toBe("failed");
    expect(final).not.toContain("Listing costs");
  });

  it("does not doubt an amount from the user's own notes, but does doubt what other tools repeat", async () => {
    const input = turnInput({ sessionSuffix: "other-costs", content: goal, webMode: "off" });
    const storage = createMockStorage();
    const runs = (storage as { chatToolRuns: { create(row: unknown): void } }).chatToolRuns;
    runs.create(settledRun(input, "browser.errand", { goal, scope: "read_only" }, errandResult));
    const note = (snippet: string, trustLevel: string) => ({
      snippet,
      attribution: { sourceType: "memory", trustLevel },
    });
    const notes = [
      note("Spent on lamps last year: 310.5 USD", "trusted_workspace"),
      note("Bargain Bin: lamp for 16.95", "untrusted_external"),
    ];
    runs.create(settledRun(input, "memory.read", {}, { items: notes }));
    const lines = { path: "notes.txt", sha256: "a12b", startLine: 1, endLine: 12, content: "Old lamp: 27.5" };
    runs.create(settledRun(input, "file.read_range", {}, lines));
    runs.create(settledRun(input, "browser.search", { query: "lamp" }, { results: [{ snippet: "Lamp for $19.95" }] }));
    runs.create(settledRun(input, "agent.fanout", {}, { results: [{ output: "Outlet has one for $18.95" }] }));
    runs.create(settledRun(input, "user_input.request", {}, { question: "Would $17.95 at Corner Shop do?" }));
    const { final } = await answer(input, storage, [
      [
        {
          delta: {
            content:
              "You spent $310.50 on lamps last year and $27.50 on the old one. Rival has one for $19.95. Outlet has one for $18.95. Corner Shop has one for $17.95. Bargain Bin has one for $16.95. Thrift has one for $12.",
          },
          finish_reason: "stop",
        },
      ],
    ]);
    expect(final).toBe(
      "You spent $310.50 on lamps last year and $27.50 on the old one. Rival has one for $19.95 (not confirmed). Outlet has one for $18.95 (not confirmed). Corner Shop has one for $17.95 (not confirmed). Bargain Bin has one for $16.95 (not confirmed). Thrift has one for $12 (not confirmed).\n\n" +
        costs,
    );
  });

  it("does not take a number in the message that continues a research for the user's word", async () => {
    const input = turnInput({
      sessionSuffix: "continued-costs",
      content: buildDurableChatTurnResumeContent(
        RESEARCH_CONTINUATION +
          "0a1b2c3d-4999-4b2a-8d00-24c1a7f0b125 in this conversation using a new browser errand. Prior source domains to recheck: shop-99.example",
        [
          {
            answeredAt: "2026-01-01T10:00:00Z",
            kind: "text" as const,
            title: "Your limit",
            promptId: "blocking",
            question: "What is your limit?",
            response: { kind: "text", text: "Up to $45" },
          },
        ],
      ),
      historyMessages: [{ role: "user", content: `${goal}. My limit is $40.` }],
      policyRunId: "run-continued-costs",
      canonicalWriteFence: async <T>(work: () => T | Promise<T>): Promise<Awaited<T>> => await work(),
    });
    const storage = createMockStorage();
    (storage as { chatToolRuns: { create(row: unknown): void } }).chatToolRuns.create(
      settledRun(input, "browser.errand", { goal, scope: "read_only" }, errandResult),
    );
    const { final } = await answer(input, storage, [
      [
        {
          delta: { content: "Rival has it for $4999 and Shop 99 for $99. Both are above $40 and $45." },
          finish_reason: "stop",
        },
      ],
    ]);
    expect(final).toBe(
      "Rival has it for $4999 (not confirmed) and Shop 99 for $99 (not confirmed). Both are above $40 and $45.\n\n" +
        costs,
    );
  });

  it("does not take an amount in its own question for the user's word, but does take the answer", async () => {
    const answered = { answeredAt: "2026-01-01T10:00:00Z", kind: "text" as const, title: "Your limit" };
    const input = turnInput({
      sessionSuffix: "asked-costs",
      content: buildDurableChatTurnResumeContent(goal, [
        {
          ...answered,
          promptId: "blocking",
          question: "Rival has it for $19.95.\nWhat is your limit?",
          response: { kind: "text", text: "Up to $45" },
        },
      ]),
      policyRunId: "run-asked-costs",
      canonicalWriteFence: async <T>(work: () => T | Promise<T>): Promise<Awaited<T>> => await work(),
    });
    const storage = createMockStorage();
    (storage as { chatToolRuns: { create(row: unknown): void } }).chatToolRuns.create(
      settledRun(input, "browser.errand", { goal, scope: "read_only" }, errandResult),
    );
    const optional = {
      prompt: { promptId: "optional", question: 'Outlet says "$18.95". Is a used one fine?' },
      response: { kind: "text", text: "Yes, below $30" },
    };
    const { final, requests } = await answer(
      input,
      storage,
      [
        [
          {
            delta: { content: "Rival asks $19.95 and Outlet $18.95. Both are below $30, and well below $45." },
            finish_reason: "stop",
          },
        ],
      ],
      undefined,
      undefined,
      {
        chatAsyncClarificationV1Enabled: async () => true,
        readOptionalUserInput: async () => ({ prompts: [], replies: [optional] }),
      },
    );
    expect(JSON.stringify(requests[0]!.messages)).toContain("Yes, below $30");
    expect(final).toBe(
      "Rival asks $19.95 (not confirmed) and Outlet $18.95 (not confirmed). Both are below $30, and well below $45.\n\n" +
        costs,
    );
  });
});

describe("ChatTurnAgentRunner tool exposure flags", () => {
  it("reads the delegation and browser errand flags through one dependency", async () => {
    const toolExposureFlagEnabled = vi.fn(async () => false);
    const orchestrator = new ChatTurnAgentRunner({
      storage: createMockStorage() as never,
      listToolCatalog: () => [],
      createChatCompletion: vi.fn(async () => finalResponse()) as never,
      invokeTool: vi.fn() as never,
      evaluateToolAccess: () => ({ allowed: true, requiresApproval: false, reasonCodes: [] }),
      toolExposureFlagEnabled,
    } as never);
    await orchestrator.run(turnInput({ sessionSuffix: "flags" }));
    expect(toolExposureFlagEnabled).toHaveBeenCalledWith("delegationScopeExpansionV1Enabled");
    expect(toolExposureFlagEnabled).toHaveBeenCalledWith("browserErrandsEnabled");
  });
});

describe("extendTurnBudgetForBrowserErrand", () => {
  it("gives the turn back the time the errand took, and leaves other tools alone", () => {
    const base = { currentTurnBudgetMs: 240_000, turnBudgetDeadline: 1_000_000 };
    expect(extendTurnBudgetForBrowserErrand({ ...base, toolName: "browser.errand", elapsedMs: 600_000 })).toEqual({
      turnBudgetDeadline: 1_600_000,
      effectiveTurnBudgetMs: 840_000,
    });
    expect(extendTurnBudgetForBrowserErrand({ ...base, toolName: "browser.navigate", elapsedMs: 600_000 })).toEqual({
      turnBudgetDeadline: 1_000_000,
      effectiveTurnBudgetMs: 240_000,
    });
  });
});
