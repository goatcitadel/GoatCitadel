import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatThreadResponse, RoutingPreflightResult, SkillTestsResponse } from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { GatewayService } from "./services/gateway-service.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

/**
 * A skill's own tests over the real Gateway. The service tests build their skills and rules by hand; these prove that
 * the model reads what Chat gives it, that the Citadel's rules and the spending limit hold, and that a run and its
 * results outlive a restart. A fake OpenAI-compatible provider answers; nothing leaves the machine.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TESTS_URL = "/api/v1/capabilities/skills/tests";
const TOKEN = "skill-tests-test-operator-1234567890";
const target = { workspaceId: "default", skillId: "bundled:impeccable" };
const REQUEST = "Use impeccable to polish the settings page of my shop.";
const DESIGN = "# Design\n\nThe shop is teal, and its buttons are never round.\n";

const ENV: Record<string, string> = {
  GATEWAY_HOST: "127.0.0.1",
  NODE_ENV: "test",
  GOATCITADEL_ALLOWED_ORIGINS: "http://localhost:5173",
  GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS: "false",
  GOATCITADEL_AUTH_MODE: "token",
  GOATCITADEL_AUTH_TOKEN: TOKEN,
  GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "false",
  GOATCITADEL_BUNDLED_POSTGRES_AUTOSTART: "false",
  GOATCITADEL_BUNDLED_POSTGRES_ENABLED: "false",
  GOATCITADEL_DATABASE_DRIVER: "sqlite",
  GOATCITADEL_DISABLE_SECRET_STORE: "true",
  GOATCITADEL_LLAMACPP_AUTOSTART: "false",
  GOATCITADEL_LLAMACPP_ENABLED: "false",
  GOATCITADEL_NPU_AUTOSTART: "false",
  GOATCITADEL_NPU_ENABLED: "false",
  GOATCITADEL_RATE_LIMIT_ENABLED: "false",
  GOATCITADEL_FEATURE_CHAT_SKILL_INSTRUCTIONS_V1_ENABLED: "true",
  OPENAI_API_KEY: "test-key-for-the-fake-server",
};

interface SentToModel {
  messages: Array<{ role: string; content: unknown }>;
  stream?: boolean;
  tools?: unknown[];
}

describe("a skill's own tests over the real Gateway", { timeout: 300_000 }, () => {
  const originalEnv = new Map<string, string | undefined>();
  const sent: SentToModel[] = [];
  /** What the model says. A pending promise is a model that is still thinking. */
  let answer: (request: string) => string | Promise<string> = () => "Teal buttons, no rounding.";
  let root = "";
  let app: FastifyInstance | undefined;
  let gateway: GatewayService | undefined;
  let provider: FakeOpenAiServer | undefined;
  let sequence = 0;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-skill-tests-"));
    provider = await startFakeOpenAiCompatibleServer(async (request) => {
      if (request.path === "/v1/models") {
        return { body: { data: ["fake-chat", "gpt-6.3-astra"].map((id) => ({ id, object: "model" })) } };
      }
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as SentToModel;
      sent.push(body);
      const content = await answer(textOf(body, "user"));
      if (!body.stream) {
        return {
          body: { model: "fake-chat", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] },
        };
      }
      const frame = {
        model: "fake-chat",
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
      };
      return { sseFrames: [JSON.stringify(frame), "[DONE]"] };
    });
    writeConfig(path.join(root, "config"), provider.baseUrl);
    fs.cpSync(path.join(REPO_ROOT, "skills", "bundled"), path.join(root, "skills", "bundled"), { recursive: true });
    for (const [key, value] of Object.entries({ ...ENV, GOATCITADEL_ROOT_DIR: root })) {
      originalEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    await start();
  }, 300_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await provider?.close();
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  });

  async function start() {
    const caught = vi.spyOn(GatewayService.prototype, "initCritical");
    app = await buildApp();
    await app.ready();
    gateway = caught.mock.contexts.at(-1) as GatewayService | undefined;
  }

  async function call(method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) {
    const headers = { authorization: `Bearer ${TOKEN}`, "idempotency-key": `skill-tests-${++sequence}` };
    return await app!.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  }

  async function ok<T>(...request: Parameters<typeof call>): Promise<T> {
    const response = await call(...request);
    expect(response.statusCode, response.body.slice(0, 2000)).toBeLessThan(300);
    return (response.headers["content-type"]?.toString().includes("json") ? response.json() : undefined) as T;
  }

  const read = () => ok<SkillTestsResponse>("GET", `${TESTS_URL}?${new URLSearchParams(target)}`);

  async function save(...tests: Array<{ request: string; mustMention: string[] }>) {
    const { version } = await read();
    return await ok<SkillTestsResponse>("PUT", TESTS_URL, { ...target, expectedVersion: version, tests });
  }

  const ended = () =>
    vi.waitFor(
      async () => {
        const tests = await read();
        expect(tests.run?.status).not.toBe("running");
        return tests;
      },
      { timeout: 60_000, interval: 50 },
    );

  /** What the model reads when somebody sends this in a new chat. */
  async function sendInChat(content: string): Promise<string> {
    const { sessionId } = await ok<{ sessionId: string }>("POST", "/api/v1/chat/sessions", {
      title: "Same request",
      workspaceId: target.workspaceId,
    });
    const url = `/api/v1/chat/sessions/${sessionId}`;
    const { decision } = await ok<RoutingPreflightResult>("POST", `${url}/route-preflight`, {
      action: "send",
      content,
      subagentPolicy: "off",
    });
    const from = sent.length;
    await ok("POST", `${url}/agent-send/stream`, {
      content,
      subagentPolicy: "off",
      providerId: decision.effectiveProviderId,
      model: decision.effectiveModel,
      routeDecision: decision,
    });
    const { trace } = (await ok<ChatThreadResponse>("GET", `${url}/thread`)).turns.at(-1)!;
    expect(trace.status).toBe("completed");
    return sent
      .slice(from)
      .map((body) => textOf(body, "system"))
      .join("\n");
  }

  it("give the model the instructions that Chat gives it, and nothing else", async () => {
    await ok("PUT", "/api/v1/workspaces/default/guidance/design", { content: DESIGN });
    await save({ request: REQUEST, mustMention: ["teal", "rounded corners"] });
    const from = sent.length;
    await ok("POST", `${TESTS_URL}/run`, target);
    const { results } = await ended();
    expect(results).toMatchObject([
      {
        outcome: "missing",
        missing: ["rounded corners"],
        answer: "Teal buttons, no rounding.",
        providerId: "fake-openai",
        model: "fake-chat",
      },
    ]);
    // No price is known for this model, and that isn't the same as free of charge.
    expect(results[0]).not.toHaveProperty("costUsd");

    const calls = sent.slice(from);
    expect(calls).toHaveLength(1);
    const [{ messages, tools }] = calls as [SentToModel];
    expect(tools).toBeUndefined();
    expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
    expect(messages[1]?.content).toBe(REQUEST);
    const [instructions, note] = String(messages[0]?.content).split(/\n\n(?=This is a test without tools: )/u);
    expect(note).toMatch(/^This is a test without tools: [^\n]+$/u);
    expect(instructions).toContain("The shop is teal");

    expect(await sendInChat(REQUEST)).toContain(instructions);

    const usage = await gateway!.storage.modelUsageEvents.list({ limit: 50 });
    const asTest = usage.items.filter(({ operationId }) => operationId?.startsWith("skill-test:"));
    expect(asTest).toMatchObject([{ callKind: "utility", workspaceId: "default" }]);
    expect(asTest[0]?.sessionId).toBeFalsy();
  });

  it("keep to the Citadel's rules and the spending limit of Chat", async () => {
    const { run: before } = await save({ request: "Use impeccable for my shop.", mustMention: ["teal"] });
    const from = sent.length;

    // This installation has a limit of $0 a day, which only stops models that are paid for by the call.
    const paid = await call("POST", `${TESTS_URL}/run`, { ...target, providerId: "openai" });
    expect(paid.statusCode).toBe(400);
    expect(paid.json().error).toContain("Your daily spending limit is $0, so paid models don't run.");

    const workspace = await gateway!.storage.workspaces.find("default");
    const { wardId } = await gateway!.storage.citadels.addWard({
      citadelId: workspace!.citadelId!,
      name: "No chats with this model",
      actionPattern: "model.chat.fake-openai",
      effect: "deny",
    });
    const denied = await call("POST", `${TESTS_URL}/run`, target);
    expect(denied.statusCode).toBe(400);
    expect(denied.json().error).toContain("A Citadel Ward denies chat with this");
    const suggestions = await call("POST", `${TESTS_URL}/suggest`, target);
    expect(suggestions.json().error).toBe(denied.json().error);
    expect(sent).toHaveLength(from);
    expect((await read()).run).toEqual(before);

    await gateway!.storage.citadels.removeWard(workspace!.citadelId!, wardId!);
    await ok("POST", `${TESTS_URL}/run`, target);
    expect((await ended()).results).toMatchObject([{ outcome: "passed" }]);
  });

  it("end at once when a person stops them, and their calls count as cancelled", async () => {
    await save({ request: "Wait", mustMention: ["teal"] });
    answer = () => new Promise<string>(() => {});
    const from = sent.length;
    const { run } = await ok<SkillTestsResponse>("POST", `${TESTS_URL}/run`, target);
    await vi.waitFor(() => expect(sent).toHaveLength(from + 1), { timeout: 60_000, interval: 50 });
    const stopped = await ok<SkillTestsResponse>("POST", `${TESTS_URL}/stop`, { ...target, runId: run?.runId });
    expect(stopped).toMatchObject({ results: [], run: { status: "stopped" } });

    const { items } = await gateway!.storage.modelUsageEvents.list({ limit: 50 });
    const calls = items.filter(({ operationId }) => operationId?.startsWith(`skill-test:${run?.runId}:`));
    expect(calls).toMatchObject([{ terminalOutcome: "cancelled" }]);
  });

  it("are kept over a restart, and a run that was cut off by it doesn't stay running", async () => {
    await save({ request: "First", mustMention: ["teal"] }, { request: "Second", mustMention: ["teal"] });
    answer = (request) => (request === "First" ? "Teal." : new Promise<string>(() => {}));
    await ok("POST", `${TESTS_URL}/run`, target);
    await vi.waitFor(async () => expect((await read()).results).toHaveLength(1), { timeout: 60_000, interval: 50 });
    const before = await read();
    expect(before.run?.status).toBe("running");

    await app!.close();
    await start();

    const after = await read();
    expect(after.run).toMatchObject({ runId: before.run?.runId, status: "interrupted" });
    expect(after).toMatchObject({ tests: before.tests, results: before.results, version: before.version });

    answer = () => "Teal again.";
    await ok("POST", `${TESTS_URL}/run`, target);
    expect((await ended()).results).toMatchObject([{ outcome: "passed" }, { outcome: "passed" }]);
  });
});

function textOf({ messages }: SentToModel, role: string): string {
  return messages
    .filter((message) => message.role === role)
    .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
    .join("\n");
}

/** Only the checked-in examples, plus the fake provider twice: as a model without a bill, and as one that has one. */
function writeConfig(configDir: string, providerBaseUrl: string): void {
  fs.mkdirSync(configDir, { recursive: true });
  const repoConfig = path.join(REPO_ROOT, "config");
  for (const name of [
    "assistant.config.example.json",
    "tool-policy.example.json",
    "budgets.example.json",
    "cron-jobs.example.json",
  ]) {
    fs.copyFileSync(path.join(repoConfig, name), path.join(configDir, name));
  }
  const config = JSON.parse(fs.readFileSync(path.join(repoConfig, "goatcitadel.example.json"), "utf8"));
  const shared = { baseUrl: providerBaseUrl, apiStyle: "openai-chat-completions" };
  config.llm = {
    activeProviderId: "fake-openai",
    activeModel: "fake-chat",
    providers: [
      { ...shared, providerId: "fake-openai", label: "Skill tests", defaultModel: "fake-chat" },
      {
        ...shared,
        providerId: "openai",
        label: "Paid model",
        apiKeyEnv: "OPENAI_API_KEY",
        defaultModel: "gpt-6.3-astra",
      },
    ],
  };
  config.assistant.approvalExplainer.enabled = false;
  config.assistant.budgets = { ...config.assistant.budgets, dailyUsdLimit: 0 };
  fs.writeFileSync(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
  const room = { contextWindow: 128_000, outputTokenLimit: 16_000 };
  fs.writeFileSync(
    path.join(configDir, "llm-model-metadata.json"),
    JSON.stringify({ version: 1, entries: { "fake-openai/fake-chat": room, "openai/gpt-6.3-astra": room } }),
  );
}
