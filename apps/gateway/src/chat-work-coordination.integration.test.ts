import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThreadResponse, ChatWorkCoordinationResponse } from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { GatewayService } from "./services/gateway-service.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

/**
 * Two chats at work at the same moment, over the real Gateway, durable runs and policy engine. The model is a local
 * fake and the search provider is stubbed; nothing leaves the machine.
 */

const TOKEN = "work-coordination-test-operator-1234567890";
const EXAMPLES = fileURLToPath(new URL("../../../config/", import.meta.url));
const SEARCH_HOST = "api.search.brave.com";
/** The other search service. It has no key here. */
const KEYLESS_HOST = "api.parallel.ai";
const QUESTION = "Search the web for the lunar catalog specification and explain its reference in one sentence.";

interface ModelRequest {
  stream?: boolean;
  tools?: Array<{ function: { name: string } }>;
  messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
}

interface Chat {
  label: string;
  sessionId: string;
  url: string;
  /** Lets the model write the chat's final answer. Until then its turn keeps running. */
  finish: () => void;
  mayFinish: Promise<void>;
  toolResults: string[];
}

describe("chats that work on the same things at the same moment", { timeout: 180_000 }, () => {
  let root = "";
  let app: FastifyInstance;
  let gateway: GatewayService;
  let model: FakeOpenAiServer | undefined;
  let sequence = 0;
  const chats = new Map<string, Chat>();
  let searches: PromiseWithResolvers<Response>[] = [];
  let refused: unknown;
  const headers = () => ({ authorization: `Bearer ${TOKEN}`, "idempotency-key": `coordination-${++sequence}` });

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-work-coordination-"));
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { hostname } = new URL(url instanceof Request ? url.url : String(url));
      if (hostname === "127.0.0.1") return realFetch(url, init);
      if (hostname !== SEARCH_HOST) return Promise.reject(new Error(`No network in this test: ${hostname}`));
      const search = Promise.withResolvers<Response>();
      init?.signal?.addEventListener("abort", () => search.reject(init.signal!.reason));
      searches.push(search);
      return search.promise;
    });
    model = await startFakeOpenAiCompatibleServer(async (request) => {
      if (request.path === "/v1/models") return { body: { data: [{ id: "fixture-chat", object: "model" }] } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      return await answerAsModel(request.body as ModelRequest);
    });
    await writeConfig(path.join(root, "config"), model.baseUrl);
    await fs.mkdir(path.join(root, "workspace", "checkout"), { recursive: true });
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
      GOATCITADEL_SEARCH_BRAVE_API_KEY: "synthetic-search-key",
      GOATCITADEL_SEARCH_PARALLEL_API_KEY: "",
      PARALLEL_API_KEY: "",
      // Chat starts a web turn with a search of its own in the built-in browser. With no browser it can't leave here.
      PLAYWRIGHT_BROWSERS_PATH: path.join(root, "no-browsers"),
    })) {
      vi.stubEnv(key, value);
    }
    const init = vi.spyOn(GatewayService.prototype, "initCritical");
    app = await buildApp();
    await app.ready();
    gateway = init.mock.contexts[0] as GatewayService;
  }, 180_000);

  beforeEach(() => {
    searches = [];
    refused = undefined;
  });

  // The Gateway runs a few turns at a time, so a chat that is left running would hold up the next test.
  afterEach(() => {
    for (const chat of chats.values()) chat.finish();
    for (const search of searches) search.resolve(found());
  });

  afterAll(async () => {
    await app?.close();
    await model?.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Uses the tool a chat's message asks for once, then answers when the test lets the chat finish. */
  async function answerAsModel({ stream, tools, messages }: ModelRequest) {
    const said = JSON.stringify(messages.filter(({ role }) => role === "user").at(-1)?.content ?? "");
    const chat = chats.get(/CHAT_\d+/u.exec(said)?.[0] ?? "");
    if (!chat || !stream) return reply(stream, "Understood.");
    const id = `call_${chat.label}`;
    const results = messages.filter((message) => message.role === "tool" && message.tool_call_id === id);
    if (results.length > 0) {
      chat.toolResults = results.map(({ content }) => JSON.stringify(content));
      await chat.mayFinish;
      return reply(stream, "All done.");
    }
    const wanted = said.includes("fs.write") ? /^fs[._]write$/u : /^browser[._]search$/u;
    const name = tools?.find((tool) => wanted.test(tool.function.name))?.function.name;
    if (!name) return reply(stream, "I have no tool for that.");
    const search = said.includes("both services")
      ? { mode: "research", providers: ["brave", "parallel"] }
      : { providers: ["brave"] };
    const args = said.includes("fs.write")
      ? { path: "notes.md", content: `${chat.label} was here\n` }
      : { query: "lunar catalog specification", backend: "official", ...search };
    return reply(stream, "", [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]);
  }

  async function api<T>(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object): Promise<T> {
    const response = await app.inject({ method, url, headers: headers(), ...(payload ? { payload } : {}) });
    expect(response.statusCode, response.body.slice(0, 2_000)).toBeLessThan(300);
    return (response.headers["content-type"]?.toString().includes("json") ? response.json() : undefined) as T;
  }

  async function newChat(
    options: { title?: string; projectId?: string; mayWrite?: boolean; hosts?: string[] } = {},
  ): Promise<Chat> {
    const { sessionId } = await api<{ sessionId: string }>("POST", "/api/v1/chat/sessions", {
      workspaceId: "default",
      title: options.title ?? "A chat",
      projectId: options.projectId,
    });
    for (const [toolPattern, constraints] of [
      ["browser.search", { allowedHosts: options.hosts ?? [SEARCH_HOST] }],
      ...(options.mayWrite ? [["fs.write", undefined] as const] : []),
    ] as const) {
      await api("POST", "/api/v1/tools/grants", {
        toolPattern,
        decision: "allow",
        scope: "session",
        scopeRef: sessionId,
        grantType: "ttl",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        constraints,
      });
    }
    const { promise: mayFinish, resolve: finish } = Promise.withResolvers<void>();
    const label = `CHAT_${chats.size + 1}`;
    const chat = { label, sessionId, url: `/api/v1/chat/sessions/${sessionId}`, finish, mayFinish, toolResults: [] };
    chats.set(label, chat);
    return chat;
  }

  /** Starts a turn and leaves it running. */
  async function start(chat: Chat, content: string, options: object = {}): Promise<void> {
    const input = {
      content: `${chat.label}: ${content}`,
      mode: "chat",
      providerId: "fake-openai",
      model: "fixture-chat",
      thinkingLevel: "extended",
      webMode: "auto",
      memoryMode: "off",
      useMemory: false,
      ...options,
    };
    const { decision } = await api<{ decision: unknown }>("POST", `${chat.url}/route-preflight`, {
      action: "send",
      ...input,
    });
    void api("POST", `${chat.url}/agent-send/stream`, { ...input, routeDecision: decision }).catch((error: unknown) => {
      refused = error;
    });
  }

  const soon = <T>(check: () => T | Promise<T>) =>
    vi.waitFor(
      () => {
        if (refused) throw refused;
        return check();
      },
      { timeout: 30_000, interval: 50 },
    );
  const notices = async (chat: Chat) =>
    (await api<ChatWorkCoordinationResponse>("GET", `${chat.url}/work-coordination`)).items;
  const turn = async (chat: Chat) => (await api<ChatThreadResponse>("GET", `${chat.url}/thread`)).turns.at(-1)!;
  const completed = (chat: Chat) =>
    soon(async () => {
      const current = await turn(chat);
      expect(current.trace.status, JSON.stringify(current.trace)).toBe("completed");
      return current;
    });
  const searchStarted = (count: number) => soon(() => expect(searches).toHaveLength(count));
  const waitsFor = (chat: Chat, other: Chat, title: string) =>
    soon(async () => expect(await notices(chat)).toEqual([{ kind: "search_wait", sessionId: other.sessionId, title }]));

  it("answers both chats from one search", async () => {
    const [first, second] = [await newChat({ title: "Moon" }), await newChat({ title: "Rocks" })];
    await start(first, QUESTION);
    await searchStarted(1);
    await start(second, QUESTION);
    await waitsFor(second, first, "Moon");
    // The first chat isn't told that someone waits, only that both look up the same topic.
    expect(await notices(first)).toEqual([{ kind: "topic", sessionId: second.sessionId, title: "Rocks" }]);

    searches[0]!.resolve(found());
    await soon(() => expect([first.toolResults.length, second.toolResults.length]).toEqual([1, 1]));
    expect(await notices(second)).toEqual([{ kind: "topic", sessionId: first.sessionId, title: "Moon" }]);
    first.finish();
    second.finish();
    for (const chat of [first, second]) {
      const { toolRuns, assistantMessage } = await completed(chat);
      expect(official(toolRuns)).toMatchObject([{ toolName: "browser.search", status: "executed" }]);
      // The model asked once and got exactly one result for that call.
      expect(chat.toolResults).toHaveLength(1);
      expect(chat.toolResults[0]).toContain("LUNAR_901");
      expect(assistantMessage?.content).toContain("All done.");
    }
    expect(searches).toHaveLength(1);
    expect([await notices(first), await notices(second)]).toEqual([[], []]);
  });

  it("lets a waiting chat be stopped and leaves the search it waited for alone", async () => {
    const [first, stopped] = [await newChat({ title: "Moon" }), await newChat()];
    await start(first, QUESTION);
    await searchStarted(1);
    await start(stopped, QUESTION);
    await waitsFor(stopped, first, "Moon");

    const { turnId } = await turn(stopped);
    await api("POST", `${stopped.url}/turns/${turnId}/cancel`, { cancelledBy: "operator" });
    await soon(async () => expect((await turn(stopped)).trace.status).toBe("cancelled"));
    expect(await notices(stopped)).toEqual([]);

    searches[0]!.resolve(found());
    first.finish();
    await completed(first);
    expect(first.toolResults[0]).toContain("LUNAR_901");
    expect(stopped.toolResults).toEqual([]);
    expect(searches).toHaveLength(1);
  });

  it("searches for itself when the chat it waits for is archived", async () => {
    const [first, second] = [await newChat({ title: "Moon" }), await newChat()];
    await start(first, QUESTION);
    await searchStarted(1);
    await start(second, QUESTION);
    await waitsFor(second, first, "Moon");

    const { items } = await api<{ items: Array<{ sessionId: string; revision: number }> }>(
      "GET",
      "/api/v1/chat/sessions?workspaceId=default&limit=100",
    );
    const { revision } = items.find(({ sessionId }) => sessionId === first.sessionId)!;
    await api("POST", `${first.url}/archive`, { expectedRevision: revision });
    expect(await notices(second)).toEqual([]);
    await searchStarted(2);
    searches[1]!.resolve(found("OWN_902"));
    await soon(() => expect(second.toolResults).toHaveLength(1));
    expect(second.toolResults[0]).toContain("OWN_902");
    second.finish();
    await completed(second);
  });

  it("searches for itself when only one of two services answered the other chat", async () => {
    const hosts = [SEARCH_HOST, KEYLESS_HOST];
    const [first, second] = [await newChat({ title: "Moon", hosts }), await newChat({ hosts })];
    const question = `${QUESTION} Ask both services.`;
    await start(first, question);
    await searchStarted(1);
    await start(second, question);
    await waitsFor(second, first, "Moon");

    searches[0]!.resolve(found());
    await searchStarted(2);
    searches[1]!.resolve(found("OWN_902"));
    await soon(() => expect([first.toolResults.length, second.toolResults.length]).toEqual([1, 1]));
    expect(first.toolResults[0]).toContain("LUNAR_901");
    expect(second.toolResults[0]).toContain("OWN_902");
    for (const chat of [first, second]) {
      chat.finish();
      await completed(chat);
    }
  });

  it("tells two chats that they change the same file, and makes both changes", async () => {
    const { projectId } = await api<{ projectId: string }>("POST", "/api/v1/chat/projects", {
      workspaceId: "default",
      name: "Notes",
      workspacePath: "checkout",
    });
    const file = path.join(root, "workspace", "checkout", "notes.md");
    const [first, second] = [
      await newChat({ title: "Release notes", projectId, mayWrite: true }),
      await newChat({ title: "Clean up", projectId, mayWrite: true }),
    ];
    const request = "Use fs.write to write the project file notes.md.";
    await start(first, request, { webMode: "off" });
    await soon(() => expect(first.toolResults).toHaveLength(1));
    expect(await fs.readFile(file, "utf8")).toBe(`${first.label} was here\n`);
    expect(await notices(first)).toEqual([]);

    await start(second, request, { webMode: "off" });
    await soon(() => expect(second.toolResults).toHaveLength(1));
    expect(await fs.readFile(file, "utf8")).toBe(`${second.label} was here\n`);
    expect(await notices(first)).toEqual([
      { kind: "file", label: "notes.md", sessionId: second.sessionId, title: "Clean up" },
    ]);
    expect(await notices(second)).toEqual([
      { kind: "file", label: "notes.md", sessionId: first.sessionId, title: "Release notes" },
    ]);
    // Neither model hears about the other chat.
    expect(JSON.stringify([first.toolResults, second.toolResults])).not.toMatch(
      /another chat|Clean up|Release notes/iu,
    );

    second.finish();
    await completed(second);
    expect(await notices(first)).toEqual([]);
    first.finish();
    await completed(first);
  });

  it("keeps working when the records of shared work are gone", async () => {
    await gateway.storage.db.exec("DROP TABLE chat_work_claims");
    const [first, second] = [await newChat(), await newChat()];
    for (const chat of [first, second]) await start(chat, QUESTION);
    await searchStarted(2);
    for (const search of searches) search.resolve(found());
    for (const chat of [first, second]) {
      chat.finish();
      const { toolRuns } = await completed(chat);
      expect(official(toolRuns)).toMatchObject([{ toolName: "browser.search", status: "executed" }]);
      expect(chat.toolResults[0]).toContain("LUNAR_901");
    }
  });
});

/** The searches the model asked for, without the one Chat starts with by itself. */
const official = (toolRuns: ChatThreadResponse["turns"][number]["toolRuns"]) =>
  toolRuns.filter(({ args }) => args?.backend === "official");

function found(reference = "LUNAR_901"): Response {
  return Response.json({
    web: { results: [{ title: "Lunar catalog", url: "https://example.edu/reference", description: reference }] },
  });
}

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

async function writeConfig(configDir: string, baseUrl: string): Promise<void> {
  await fs.mkdir(configDir);
  for (const name of ["assistant.config.example.json", "budgets.example.json", "cron-jobs.example.json"]) {
    await fs.copyFile(path.join(EXAMPLES, name), path.join(configDir, name));
  }
  const config = JSON.parse(await fs.readFile(path.join(EXAMPLES, "goatcitadel.example.json"), "utf8"));
  const policy = JSON.parse(await fs.readFile(path.join(EXAMPLES, "tool-policy.example.json"), "utf8"));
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
  config.assistant.toolApprovalMode = "bypass";
  config.assistant.web.firecrawl.enabled = false;
  for (const { tools, sandbox } of [config.toolPolicy, policy]) {
    tools.approvalMode = "bypass";
    tools.allow.push("browser.search", "fs.write");
    tools.deny = tools.deny.filter((name: string) => name !== "fs.write");
    sandbox.networkAllowlist = ["127.0.0.1", SEARCH_HOST, KEYLESS_HOST];
  }
  await fs.writeFile(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
  await fs.writeFile(path.join(configDir, "tool-policy.json"), JSON.stringify(policy));
  await fs.writeFile(
    path.join(configDir, "llm-model-metadata.json"),
    JSON.stringify({
      version: 1,
      entries: { "fake-openai/fixture-chat": { contextWindow: 128_000, outputTokenLimit: 16_000 } },
    }),
  );
}
