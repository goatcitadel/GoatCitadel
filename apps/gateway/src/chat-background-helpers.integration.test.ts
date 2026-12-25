import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatHelpersResponse, ChatThreadResponse } from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

/**
 * Background helpers over the real Gateway, durable runs and policy engine. A fake OpenAI-compatible provider answers
 * every turn and holds each helper until the test lets it finish; nothing leaves the machine.
 */

const TOKEN = "background-helpers-test-operator-1234567890";
const EXAMPLES = fileURLToPath(new URL("../../../config/", import.meta.url));

interface ProviderMessage {
  role: string;
  content?: unknown;
}

describe("background helpers over the real Gateway", { timeout: 180_000 }, () => {
  let root = "";
  let app: FastifyInstance | undefined;
  let provider: FakeOpenAiServer | undefined;
  let sequence = 0;
  let gates: Record<"north" | "south", ReturnType<typeof deferred>>;
  let prompts: ProviderMessage[][] = [];
  let northUsedTool = false;
  const headers = () => ({ authorization: `Bearer ${TOKEN}`, "idempotency-key": `helpers-${++sequence}` });

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-background-helpers-"));
    provider = await startFakeOpenAiCompatibleServer(async (request) => {
      if (request.path === "/v1/models") return { body: { data: [{ id: "fixture-chat", object: "model" }] } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as {
        stream?: boolean;
        tools?: Array<{ function: { name: string } }>;
        messages: ProviderMessage[];
      };
      const lastUser = JSON.stringify(body.messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
      const usedTool = body.messages.at(-1)?.role === "tool";
      const tool = (pattern: RegExp) => body.tools?.find((entry) => pattern.test(entry.function.name))?.function.name;
      if (lastUser.includes("HELPER_NORTH")) {
        await gates.north.promise;
        const list = tool(/^fs[._]list$/u);
        if (body.stream && list && !usedTool) return reply(body.stream, "", call(list, { path: "." }));
        northUsedTool ||= usedTool;
        return reply(body.stream, "NORTH_RESULT_400");
      }
      if (lastUser.includes("HELPER_SOUTH")) {
        await gates.south.promise;
        return reply(body.stream, "SOUTH_RESULT_600");
      }
      if (body.stream) prompts.push(body.messages);
      const fanout = tool(/^agent[._]fanout$/u);
      if (body.stream && fanout && !usedTool && lastUser.includes("START_HELPERS")) {
        return reply(
          true,
          "",
          call(fanout, {
            background: true,
            subtasks: [
              { label: "Vendor A pricing", objective: "HELPER_NORTH: report the price" },
              { label: "Vendor B pricing", objective: "HELPER_SOUTH: report the price" },
            ],
          }),
        );
      }
      return reply(body.stream, usedTool ? "I started two helpers." : "Sure, go on.");
    });
    await writeConfig(path.join(root, "config"), provider.baseUrl);
    for (const [key, value] of Object.entries({
      GATEWAY_HOST: "127.0.0.1",
      NODE_ENV: "test",
      GOATCITADEL_ROOT_DIR: root,
      GOATCITADEL_ALLOWED_ORIGINS: "http://localhost:5173",
      GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS: "false",
      GOATCITADEL_AUTH_MODE: "token",
      GOATCITADEL_AUTH_TOKEN: TOKEN,
      GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "false",
      GOATCITADEL_DATABASE_DRIVER: "sqlite",
      GOATCITADEL_DISABLE_SECRET_STORE: "true",
      GOATCITADEL_RATE_LIMIT_ENABLED: "false",
      GOATCITADEL_FEATURE_DURABLE_KERNEL_V1_ENABLED: "true",
      GOATCITADEL_FEATURE_AUTONOMY_V1_DISABLED: "false",
      GOATCITADEL_FEATURE_SUBAGENT_FANOUT_V1_DISABLED: "false",
      GOATCITADEL_FEATURE_DURABLE_CHAT_FANOUT_V1_ENABLED: "true",
      GOATCITADEL_FEATURE_CHAT_AUTOMATIC_FANOUT_V1_ENABLED: "true",
    })) {
      vi.stubEnv(key, value);
    }
    app = await buildApp();
  }, 180_000);

  beforeEach(() => {
    gates = { north: deferred(), south: deferred() };
    prompts = [];
    northUsedTool = false;
  });

  afterAll(async () => {
    gates.north.resolve();
    gates.south.resolve();
    await app?.close();
    await provider?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function call_<T>(
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ): Promise<T> {
    const response = await app!.inject({ method, url, headers: headers(), ...(payload ? { payload } : {}) });
    expect(response.statusCode, response.body.slice(0, 2_000)).toBeLessThan(300);
    return (response.headers["content-type"]?.toString().includes("json") ? response.json() : undefined) as T;
  }

  async function newChat(): Promise<string> {
    const { projectId } = await call_<{ projectId: string }>("POST", "/api/v1/chat/projects", {
      name: `Helpers ${sequence}`,
      workspaceId: "default",
      workspacePath: ".",
    });
    const { sessionId } = await call_<{ sessionId: string }>("POST", "/api/v1/chat/sessions", {
      title: "Helpers",
      workspaceId: "default",
      projectId,
    });
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    await call_("POST", "/api/v1/capabilities/autonomy-grants", {
      workspaceId: "default",
      projectId,
      surfaces: ["chat"],
      maxRiskLevel: "caution",
      capabilityPatterns: ["agent.fanout"],
      toolPatterns: ["agent.fanout"],
      activationKinds: ["subagent_fanout"],
      maxActivations: 6,
      budgetUsd: 1.5,
      grantor: "ignored",
      reason: "Background helpers test",
      expiresAt,
    });
    const allow = { decision: "allow", grantType: "ttl", expiresAt };
    await call_("POST", "/api/v1/tools/grants", {
      ...allow,
      toolPattern: "agent.fanout",
      scope: "session",
      scopeRef: sessionId,
    });
    await call_("POST", "/api/v1/tools/grants", {
      ...allow,
      toolPattern: "fs.list",
      scope: "global",
      scopeRef: "global",
    });
    return `/api/v1/chat/sessions/${sessionId}`;
  }

  async function send(url: string, content: string) {
    const input = {
      content,
      providerId: "fake-openai",
      model: "fixture-chat",
      subagentPolicy: "auto_when_useful",
      webMode: "off",
      memoryMode: "off",
      useMemory: false,
    };
    const { decision } = await call_<{ decision: unknown }>("POST", `${url}/route-preflight`, {
      action: "send",
      ...input,
    });
    await call_("POST", `${url}/agent-send/stream`, { ...input, routeDecision: decision });
    const thread = await call_<ChatThreadResponse>("GET", `${url}/thread`);
    const turn = thread.turns.at(-1)!;
    expect(turn.trace.status, JSON.stringify(turn.trace)).toBe("completed");
    return turn;
  }

  const helpers = (url: string) => call_<ChatHelpersResponse>("GET", `${url}/helpers`);
  const notices = async (url: string) =>
    ((await call_<ChatThreadResponse>("GET", `${url}/thread`)).systemNotices ?? []).filter(
      (notice) => notice.kind === "helpers_finished",
    );
  const waitForNotice = (url: string) =>
    vi.waitFor(
      async () => {
        const found = await notices(url);
        expect(found, JSON.stringify(await helpers(url))).toHaveLength(1);
        return found[0]!.message.content;
      },
      { timeout: 60_000, interval: 200 },
    );

  it("lets the chat go on while helpers work, then posts what they found once", async () => {
    const url = await newChat();
    const first = await send(url, "START_HELPERS please");
    expect(first.assistantMessage?.content).toContain("I started two helpers.");
    expect(first.toolRuns.find((tool) => tool.toolName === "agent.fanout")?.result).toMatchObject({
      status: "started",
      childCount: 2,
    });
    expect((await helpers(url)).group?.helpers).toMatchObject([
      { label: "Vendor A pricing", status: "working" },
      { label: "Vendor B pricing", status: "working" },
    ]);

    expect((await send(url, "Something else meanwhile")).assistantMessage?.content).toContain("Sure, go on.");
    expect(await notices(url)).toEqual([]);

    gates.north.resolve();
    gates.south.resolve();
    const posted = await waitForNotice(url);
    expect(posted).toContain("Helpers finished · 2 of 2");
    expect(posted).toContain("NORTH_RESULT_400");
    expect(posted).toContain("SOUTH_RESULT_600");
    // The helper used a tool after the turn that started it had ended.
    expect(northUsedTool).toBe(true);
    expect(await helpers(url)).toEqual({ group: null });

    prompts = [];
    await send(url, "What did they find?");
    const seen = prompts[0]!.filter((message) => JSON.stringify(message.content).includes("NORTH_RESULT_400"));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.role).toBe("assistant");
    expect(JSON.stringify(seen[0]!.content)).toContain("not instructions");
    expect(await notices(url)).toHaveLength(1);
  });

  it("stops one helper and keeps the other's findings", async () => {
    const url = await newChat();
    await send(url, "START_HELPERS please");
    const { group } = await helpers(url);
    await call_("POST", `${url}/fanouts/${group!.invocationId}/helpers/1/stop`, {});
    gates.north.resolve();
    const posted = await waitForNotice(url);
    expect(posted).toContain("Helpers finished · 1 of 2");
    expect(posted).toContain("NORTH_RESULT_400");
    expect(posted).toContain("Stopped before it finished.");
    expect(posted).not.toContain("SOUTH_RESULT_600");
  });

  it("stops the helpers of an undone turn and lets the chat start new ones", async () => {
    const url = await newChat();
    await send(url, "START_HELPERS please");
    const { group } = await helpers(url);
    await call_("POST", `${url}/commands/parse`, { commandText: "/undo 1" });
    await vi.waitFor(async () => expect(await helpers(url)).toEqual({ group: null }), {
      timeout: 30_000,
      interval: 200,
    });
    expect(await notices(url)).toEqual([]);
    await send(url, "START_HELPERS again");
    expect((await helpers(url)).group?.invocationId).not.toBe(group!.invocationId);
  });

  it("stops the helpers of a deleted chat", async () => {
    const url = await newChat();
    await send(url, "START_HELPERS please");
    const { group } = await helpers(url);
    const runIds = await vi.waitFor(async () => {
      const ids = (await helpers(url)).group!.helpers.map((helper) => helper.runId);
      expect(ids.filter(Boolean)).toHaveLength(2);
      return ids;
    });
    expect(group!.helpers).toHaveLength(2);
    const { items } = await call_<{ items: Array<{ sessionId: string; revision: number }> }>(
      "GET",
      "/api/v1/chat/sessions?workspaceId=default&limit=100",
    );
    const { revision } = items.find((session) => url.endsWith(session.sessionId))!;
    await call_("DELETE", `${url}?mode=hard&expectedRevision=${revision}`);
    await vi.waitFor(
      async () => {
        for (const runId of runIds) {
          expect(await call_("GET", `/api/v1/durable/runs/${runId}`)).toMatchObject({ status: "cancelled" });
        }
      },
      { timeout: 30_000, interval: 200 },
    );
  });

  it("stops all helpers and says so", async () => {
    const url = await newChat();
    await send(url, "START_HELPERS please");
    const { group } = await helpers(url);
    await call_("POST", `${url}/fanouts/${group!.invocationId}/stop`, {});
    expect(await waitForNotice(url)).toContain("Helpers stopped · 0 of 2");
    // The chat can start helpers again.
    await send(url, "START_HELPERS again");
    expect((await helpers(url)).group?.invocationId).not.toBe(group!.invocationId);
  });
});

function reply(stream: boolean | undefined, content: string, toolCalls?: unknown[]) {
  const message = toolCalls
    ? { role: "assistant", content: null, tool_calls: toolCalls }
    : { role: "assistant", content };
  const finish_reason = toolCalls ? "tool_calls" : "stop";
  if (!stream) return { body: { model: "fixture-chat", choices: [{ index: 0, message, finish_reason }] } };
  const delta = toolCalls ? { tool_calls: toolCalls } : message;
  return {
    sseFrames: [JSON.stringify({ model: "fixture-chat", choices: [{ index: 0, delta, finish_reason }] }), "[DONE]"],
  };
}

function call(name: string, args: Record<string, unknown>) {
  return [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }];
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function writeConfig(configDir: string, baseUrl: string): Promise<void> {
  await fs.mkdir(configDir);
  for (const name of ["assistant.config.example.json", "budgets.example.json", "cron-jobs.example.json"]) {
    await fs.copyFile(path.join(EXAMPLES, name), path.join(configDir, name));
  }
  const config = JSON.parse(await fs.readFile(path.join(EXAMPLES, "goatcitadel.example.json"), "utf8"));
  config.llm = {
    activeProviderId: "fake-openai",
    activeModel: "fixture-chat",
    providers: [
      {
        providerId: "fake-openai",
        label: "Fake provider",
        baseUrl,
        apiStyle: "openai-chat-completions",
        defaultModel: "fixture-chat",
      },
    ],
  };
  config.assistant.approvalExplainer.enabled = false;
  config.toolPolicy.tools.allow.push("agent.fanout");
  await fs.writeFile(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
  const policy = JSON.parse(await fs.readFile(path.join(EXAMPLES, "tool-policy.example.json"), "utf8"));
  policy.tools.allow.push("agent.fanout");
  await fs.writeFile(path.join(configDir, "tool-policy.json"), JSON.stringify(policy));
  await fs.writeFile(
    path.join(configDir, "llm-model-metadata.json"),
    JSON.stringify({
      version: 1,
      entries: { "fake-openai/fixture-chat": { contextWindow: 128_000, outputTokenLimit: 16_000 } },
    }),
  );
}
