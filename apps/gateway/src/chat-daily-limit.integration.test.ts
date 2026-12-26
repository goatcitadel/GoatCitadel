import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatReplyLimits, RoutingPreflightResult } from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { GatewayService } from "./services/gateway-service.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

const TOKEN = "chat-daily-limit-token-1234567890";
const ENV = {
  GATEWAY_HOST: "127.0.0.1",
  NODE_ENV: "test",
  GOATCITADEL_ALLOWED_ORIGINS: "http://localhost:5173",
  GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS: "false",
  GOATCITADEL_AUTH_MODE: "token",
  GOATCITADEL_AUTH_TOKEN: TOKEN,
  GOATCITADEL_DATABASE_DRIVER: "sqlite",
  GOATCITADEL_RATE_LIMIT_ENABLED: "false",
  OPENAI_API_KEY: "test-key-for-the-fake-server",
};
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("the limits a user sets for Chat", { timeout: 180_000 }, () => {
  const originalEnv = new Map<string, string | undefined>();
  let root = "";
  let provider: FakeOpenAiServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await provider?.close();
    provider = undefined;
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  });

  it.each<{ name: string; budgets: Budgets; spentUsd: number; limitUsd: number | null }>([
    { name: "a limit set in Settings", budgets: { dailyUsdLimit: 1 }, spentUsd: 5, limitUsd: 1 },
    { name: "an amount written by hand before", budgets: { dailyUsdHardCap: 1 }, spentUsd: 5, limitUsd: 1 },
  ])("does not call the model once today's cost is over $name", async ({ budgets, spentUsd, limitUsd }) => {
    const { chatCalls, usage, body, dailySpending } = await sendOneMessage(budgets, spentUsd);
    expect({ chatCalls, usage }).toEqual({ chatCalls: [], usage: [] });
    expect(body).toContain("Today's spending limit is reached: $5.00 of $1.00 used.");
    expect(body).toContain('"failureClass":"budget_exceeded"');
    expect(body).not.toContain("A normal reply.");
    expect(dailySpending).toMatchObject({ limitUsd, spentUsd, unpricedCalls: 0 });
  });

  it.each<{ name: string; budgets: Budgets; spentUsd: number; limitUsd: number | null }>([
    { name: "nobody set a limit", budgets: {}, spentUsd: 100, limitUsd: null },
    {
      name: "only the amount every installation came with is there",
      budgets: { dailyUsdHardCap: 50 },
      spentUsd: 100,
      limitUsd: null,
    },
    {
      name: "the limit was removed",
      budgets: { dailyUsdLimit: null, dailyUsdHardCap: 1 },
      spentUsd: 5,
      limitUsd: null,
    },
    { name: "today's cost is below the limit", budgets: { dailyUsdLimit: 10 }, spentUsd: 5, limitUsd: 10 },
  ])("replies when $name", async ({ budgets, spentUsd, limitUsd }) => {
    const { chatCalls, body, dailySpending, chatReplyLimits } = await sendOneMessage(budgets, spentUsd);
    expect(chatReplyLimits).toEqual({ maxMinutes: null, maxToolCalls: null });
    expect(chatCalls.length).toBeGreaterThan(0);
    expect(body).toContain("A normal reply.");
    expect(body).not.toContain("spending limit");
    expect(dailySpending?.limitUsd).toBe(limitUsd);
    expect(dailySpending?.spentUsd).toBeGreaterThan(spentUsd);
  });

  it("stops a reply at the user's own tool-call limit, read from the saved settings", async () => {
    const { body, chatReplyLimits } = await sendOneMessage({ chatReplyLimits: { maxToolCalls: 2 } }, 0, true);
    expect(chatReplyLimits).toEqual({ maxMinutes: null, maxToolCalls: 2 });
    expect(body).toContain('"replyStop":"user_limit"');
    expect(body).toContain("This reply reached the limit you set (2 tool calls) before the work was finished.");
  });

  /** Sends one Chat message on a real Gateway whose paid model is a local fake, after `spentUsd` was spent today. */
  async function sendOneMessage(budgets: Budgets, spentUsd: number, keepsSearching = false) {
    const chatCalls: string[] = [];
    provider = await startFakeOpenAiCompatibleServer(async (request) => {
      if (request.path !== "/v1/chat/completions")
        return { body: { data: [{ id: "gpt-6.3-astra", object: "model" }] } };
      const body = request.body as { stream?: boolean; messages: { content: unknown }[]; tools?: unknown[] };
      chatCalls.push(JSON.stringify(body.messages.at(-1)?.content).slice(0, 160));
      const usage = { prompt_tokens: 1_000, completion_tokens: 1_000, prompt_tokens_details: { cached_tokens: 0 } };
      const search = {
        index: 0,
        id: `search-${chatCalls.length}`,
        type: "function",
        function: { name: "capabilities_search", arguments: JSON.stringify({ query: `topic ${chatCalls.length}` }) },
      };
      const message =
        keepsSearching && body.tools?.length
          ? { role: "assistant", content: "", tool_calls: [search] }
          : { role: "assistant", content: "A normal reply." };
      if (!body.stream)
        return { body: { model: "gpt-6.3-astra", choices: [{ index: 0, message, finish_reason: "stop" }], usage } };
      const frame = { model: "gpt-6.3-astra", choices: [{ index: 0, delta: message, finish_reason: "stop" }], usage };
      return { sseFrames: [JSON.stringify(frame), "[DONE]"] };
    });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-chat-daily-limit-"));
    writeConfig(path.join(root, "config"), provider.baseUrl, budgets);
    for (const [key, value] of Object.entries({ ...ENV, GOATCITADEL_ROOT_DIR: root })) {
      if (!originalEnv.has(key)) originalEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    const init = vi.spyOn(GatewayService.prototype, "initCritical");
    const app = await buildApp();
    try {
      await app.ready();
      const gateway = init.mock.contexts[0] as GatewayService;
      await gateway.storage.costLedger.insert({
        sessionId: "earlier-work",
        tokenInput: 1_000,
        tokenOutput: 1_000,
        tokenCachedInput: 0,
        costUsd: spentUsd,
        createdAt: new Date().toISOString(),
      });
      const post = (url: string, key: string, payload: object) =>
        app.inject({
          method: "POST",
          url,
          headers: { authorization: `Bearer ${TOKEN}`, "idempotency-key": key },
          payload,
        });
      const created = await post("/api/v1/chat/sessions", "limit-session", { title: "Daily limit" });
      expect(created.statusCode, created.body).toBe(201);
      const chat = `/api/v1/chat/sessions/${created.json<{ sessionId: string }>().sessionId}`;
      const content = keepsSearching ? "Find out which of your tools can work with my calendar." : "Say hello.";
      const preflight = await post(`${chat}/route-preflight`, "limit-preflight", {
        action: "send",
        content,
        subagentPolicy: "off",
      });
      const { decision } = preflight.json<RoutingPreflightResult>();
      const reply = await post(`${chat}/agent-send/stream`, "limit-send", {
        content,
        providerId: decision.effectiveProviderId,
        model: decision.effectiveModel,
        subagentPolicy: "off",
        routeDecision: decision,
      });
      const events = await gateway.storage.modelUsageEvents.list({ limit: 10 });
      const settings = await gateway.getSettings();
      return {
        chatCalls,
        usage: events.items.map(({ callKind, usagePool, costUsd }) => ({ callKind, usagePool, costUsd })),
        body: reply.body,
        dailySpending: settings.dailySpending,
        chatReplyLimits: settings.chatReplyLimits,
      };
    } finally {
      await app.close();
    }
  }
});

type Budgets = { dailyUsdLimit?: number | null; dailyUsdHardCap?: number; chatReplyLimits?: ChatReplyLimits };

function writeConfig(configDir: string, providerBaseUrl: string, budgets: Budgets): void {
  fs.cpSync(path.join(REPO_ROOT, "config"), configDir, { recursive: true });
  const config = JSON.parse(fs.readFileSync(path.join(configDir, "goatcitadel.example.json"), "utf8"));
  config.llm = {
    activeProviderId: "openai",
    activeModel: "gpt-6.3-astra",
    providers: [
      {
        providerId: "openai",
        label: "Fake OpenAI",
        baseUrl: providerBaseUrl,
        apiStyle: "openai-chat-completions",
        apiKeyEnv: "OPENAI_API_KEY",
        defaultModel: "gpt-6.3-astra",
      },
    ],
  };
  Object.assign(config.assistant.budgets, budgets);
  fs.writeFileSync(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
  const metadataPath = path.join(configDir, "llm-model-metadata.json");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  metadata.entries["openai/gpt-6.3-astra"] = { contextWindow: 128_000, outputTokenLimit: 16_000 };
  fs.writeFileSync(metadataPath, JSON.stringify(metadata));
}
