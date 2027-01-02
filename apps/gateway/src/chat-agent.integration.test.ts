import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BUILTIN_AGENT_PROFILES,
  type AgentAccessInput,
  type AgentActivityPage,
  type AgentModel,
  type AgentProfileRecord,
  type AgentRevisionPage,
  type AgentRunDetail,
  type AgentRuntimePreview,
  type ChatThreadResponse,
} from "@goatcitadel/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

const providerId = "chat-agent-fixture";
const model = "fixture-chat";
const other = "fixture-careful";
const TOKEN = "chat-agent-test-operator-token";
const TOOL = "memory.search";

/** Each check reads the request the provider received, because that is what the model works from. */
describe("a chat that uses an agent", { timeout: 60_000 }, () => {
  let root: string;
  let gateway: Awaited<ReturnType<typeof buildApp>>;
  let provider: FakeOpenAiServer;
  let useTool = false;
  /** Calls the tool even when it was not offered. */
  let forceTool = false;
  let sequence = 0;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-chat-agent-"));
    provider = await startFakeOpenAiCompatibleServer((request) => {
      if (request.path === "/v1/models")
        return { body: { data: [model, other].map((id) => ({ id, object: "model" })) } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as { stream?: boolean; tools?: Array<{ function: { name: string } }> };
      const tool = forceTool || (useTool && body.tools?.find((entry) => entry.function.name === "memory_search"));
      if (tool) useTool = forceTool = false;
      const message = tool
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${sequence}`,
                type: "function",
                function: { name: "memory_search", arguments: JSON.stringify({ query: "release" }) },
              },
            ],
          }
        : { role: "assistant", content: "Finished." };
      const finish_reason = tool ? "tool_calls" : "stop";
      return body.stream
        ? { sseFrames: [JSON.stringify({ model, choices: [{ index: 0, delta: message, finish_reason }] }), "[DONE]"] }
        : { body: { model, choices: [{ index: 0, message, finish_reason }] } };
    });
    await writeConfig();
    gateway = await buildApp();
  }, 90_000);

  afterAll(async () => {
    await gateway?.close();
    await provider?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("gives the model the chosen agent, and the next message whatever the chat uses then", async () => {
    const alpha = await createAgent("alpha", "Read the ALPHA ledger first.");
    const beta = await createAgent("beta", "Read the BETA ledger first.");
    const chat = await createChat();
    expect(await sent(chat, "Compare the two release plans.")).not.toContain("Agent for this chat");

    await choose(chat, alpha.agentId);
    const withAlpha = await sent(chat, "Compare them again.");
    expect(withAlpha).toContain("ALPHA ledger");
    expect(withAlpha).toContain("Agent alpha");
    const preview = await request<AgentRuntimePreview>("GET", `/api/v1/agents/${alpha.agentId}/effective`, 200);
    expect(withAlpha).toContain(JSON.stringify(preview.chatInstructions).slice(1, -1));
    expect(preview.unused.map(({ setting }) => setting)).toEqual(["defaultTools"]);

    await editApproach(alpha, "Read the GAMMA ledger first.");
    const edited = await sent(chat, "And once more.");
    expect(edited).toContain("GAMMA ledger");
    expect(edited).not.toContain("ALPHA ledger");

    await choose(chat, beta.agentId);
    const withBeta = await sent(chat, "Now with the other agent.");
    expect(withBeta).toContain("BETA ledger");
    expect(withBeta).not.toContain("GAMMA ledger");

    await choose(chat, null);
    expect(await sent(chat, "And without one.")).not.toContain("Agent for this chat");

    // The conversation says which agent each message really had, by the name the agent has now.
    const { turns } = await request<ChatThreadResponse>("GET", `${chat}/thread`, 200);
    const [a, b] = [alpha, beta].map(({ agentId, name }) => ({ agentId, name }));
    expect(turns.map((turn) => turn.agent)).toEqual([null, a, a, b, null]);

    // A copy of the conversation says the same, and so does a copy of that copy.
    let [copied, last] = [chat, turns.at(-1)!.turnId];
    for (let copy = 0; copy < 2; copy += 1) {
      const { session } = await request<{ session: { sessionId: string; revision: number } }>(
        "POST",
        `${copied}/turns/${last}/fork`,
        201,
        { expectedRevision: await sessionRevision(copied) },
      );
      copied = `/api/v1/chat/sessions/${session.sessionId}`;
      const thread = await request<ChatThreadResponse>("GET", `${copied}/thread`, 200);
      expect(thread.turns.map((turn) => turn.agent)).toEqual([null, a, a, b, null]);
      last = thread.turns.at(-1)!.turnId;
    }
  });

  it("keeps the agent on a short lookup, which otherwise gets a cut-down prompt", async () => {
    const agent = await createAgent("lookup", "Read the LOOKUP ledger first.");
    const chat = await createChat();
    await choose(chat, agent.agentId);
    expect(await sent(chat, "What is the weather in Paris today?", { webMode: "auto" })).toContain("LOOKUP ledger");
  });

  it("offers the same tools with an agent as without one", async () => {
    const agent = await createAgent("tools", "Use every tool.");
    const plain = await createChat();
    const chat = await createChat();
    await choose(chat, agent.agentId);
    const toolsIn = (body: string) =>
      (JSON.parse(body) as { tools?: Array<{ function: { name: string } }> }).tools?.map((tool) => tool.function.name);
    // A short lookup that opens a chat gets a cut-down prompt with its own tools.
    for (const [text, webMode] of [
      ["What is the weather in Paris today?", "auto"],
      ["Summarise the release plan.", "off"],
    ] as const)
      expect(toolsIn(await sent(chat, text, { webMode }))).toEqual(toolsIn(await sent(plain, text, { webMode })));
  });

  it("offers a limited agent only the tools its settings allow, and never a write to memory", async () => {
    const chat = await createChat();
    const names = async (access: AgentAccessInput) => {
      const agent = await createAgent(`limited-${++sequence}`, "Look first.", access);
      await choose(chat, agent.agentId);
      const body = JSON.parse(await sent(chat, "Use memory.search and memory.write for the release note.")) as {
        tools?: Array<{ function: { name: string } }>;
      };
      return (body.tools ?? []).map((tool) => tool.function.name);
    };
    expect(await names({ tools: { mode: "inherit" } })).toEqual(expect.arrayContaining(["memory_search"]));
    expect(await names({ tools: { mode: "only", names: ["time.now"] } })).not.toContain("memory_search");
    expect(await names({ tools: { mode: "inherit", deny: ["memory.*"] } })).not.toContain("memory_search");
    const readOnly = await names({ memory: "read_only" });
    expect(readOnly).toContain("memory_search");
    expect(readOnly).not.toContain("memory_write");
    expect(await names({ memory: "off" })).not.toContain("memory_search");

    const { turns } = await request<ChatThreadResponse>("GET", `${chat}/thread`, 200);
    expect(turns.map((turn) => turn.trace.memoryMode)).toEqual(["on", "on", "on", "read_only", "off"]);
    // The agent's limit is not the chat's own setting.
    expect(await request("GET", `${chat}/prefs`, 200)).toMatchObject({ memoryMode: "on" });
  });

  it("refuses a blocked tool the model calls anyway", async () => {
    const agent = await createAgent("blocked", "Look first.", { tools: { mode: "inherit", deny: [TOOL] } });
    const chat = await createChat();
    await choose(chat, agent.agentId);
    forceTool = true;
    const response = await send(chat, "Use memory.search for the release note.");
    expect(response.statusCode, response.body).toBe(200);
    const { turns } = await request<ChatThreadResponse>("GET", `${chat}/thread`, 200);
    const runs = turns.at(-1)!.toolRuns.filter((run) => run.toolName === TOOL || run.toolName === "memory_search");
    expect(runs.every((run) => run.status !== "executed" && !run.approvalId)).toBe(true);
  });

  it("makes the agent's model the chat's own, and goes back to the usual one without it", async () => {
    const agent = await createAgent("careful", "Look twice.");
    const careful = { providerId, model: other };
    const saved = await edit(agent, { model: careful });
    expect(saved.model).toEqual(careful);
    const chat = await createChat();
    expect(await request("GET", `${chat}/prefs`, 200)).toMatchObject({ model });
    await choose(chat, agent.agentId);
    expect(await request("GET", `${chat}/prefs`, 200)).toMatchObject(careful);
    // The check before sending gets no model, so it has to find the saved one.
    const unnamed = { providerId: undefined, model: undefined };
    expect(JSON.parse(await sent(chat, "Compare the plans.", unnamed))).toMatchObject({ model: other });
    const preview = await request<AgentRuntimePreview>("GET", `/api/v1/agents/${agent.agentId}/effective`, 200);
    expect(preview.model).toEqual(careful);

    // Choosing the same agent again must not undo what was chosen in the chat since.
    const own = await request<{ revision: number }>("PATCH", `${chat}/prefs`, 200, {
      model,
      expectedRevision: await revision(chat),
    });
    expect(own).toMatchObject({ model });
    await choose(chat, agent.agentId);
    expect(await request("GET", `${chat}/prefs`, 200)).toMatchObject({ model });

    const left = await createChat();
    await choose(left, agent.agentId);
    await choose(left, null);
    expect(await request("GET", `${left}/prefs`, 200)).toMatchObject({ providerId, model });
  });

  it("refuses an agent whose model can't run, and says why in its preview", async () => {
    const agent = await createAgent("unready", "Look twice.");
    await edit(agent, { model: { providerId: "missing", model: "x" } });
    const chat = await createChat();
    const refused = await inject("PATCH", `${chat}/prefs`, {
      agentId: agent.agentId,
      expectedRevision: await revision(chat),
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toContain("isn't set up");
    const { unused } = await request<AgentRuntimePreview>("GET", `/api/v1/agents/${agent.agentId}/effective`, 200);
    expect(unused[0]).toEqual({ setting: "model", reason: expect.stringContaining("isn't set up") });
  });

  it("runs a worker on its agent's model, in a chat that uses another", async () => {
    const agent = await createAgent("worker", "Look twice.");
    await edit(agent, { model: { providerId, model: other } });
    const chat = await createChat();
    await sent(chat, "Look at the ledgers.");
    const start = provider.requests.length;
    await request("POST", `${chat}/delegate`, 200, {
      objective: "Check the ledgers.",
      roles: [agent.roleId],
      providerId,
      model,
    });
    const models = completionBodies(start).map((body) => (JSON.parse(body) as { model: string }).model);
    expect(models).toContain(other);
    expect(await request("GET", `${chat}/prefs`, 200)).toMatchObject({ model });
  });

  it("holds the agent's tool-call limit across an approval", async () => {
    const agent = await createAgent("brief", "Look once.");
    await edit(agent, { limits: { toolCalls: 1 } });
    const chat = await createChat();
    await choose(chat, agent.agentId);
    useTool = true;
    await send(chat, "Use memory.search for the release note.");
    const waiting = await turnIn(chat, "waiting_for_approval");
    const { approvalId } = waiting.toolRuns.find((run) => run.toolName === TOOL)!;
    const start = provider.requests.length;
    await request("POST", "/api/v1/chat/tools/approve-repeatedly", 200, {
      sessionId: chat.split("/").at(-1),
      approvalId,
      scope: "session",
    });
    const stopped = await turnIn(chat, "partial");
    expect(stopped.trace.failure).toMatchObject({
      replyStop: "agent_limit",
      message: expect.stringContaining("(1 tool call)"),
    });
    expect(completionBodies(start).some((body) => "tools" in (JSON.parse(body) as object))).toBe(false);
  });

  it("refuses an agent it can't use, and sends the model nothing", async () => {
    const agent = await createAgent("retired", "Read the RETIRED ledger first.");
    const chat = await createChat();
    await choose(chat, agent.agentId);
    await request("POST", `/api/v1/agents/${agent.agentId}/archive`, 200, {});
    const start = provider.requests.length;
    const refused = await send(chat, "Go on.");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toContain("archived");
    expect(provider.requests.slice(start).filter(({ path: url }) => url.endsWith("/completions"))).toEqual([]);

    const { turns } = await request<ChatThreadResponse>("GET", `${chat}/thread`, 200);
    expect(turns).toEqual([]);
    const messages = JSON.stringify(await request("GET", `${chat}/messages`, 200));
    expect(messages).not.toContain("Go on.");

    const other = await createChat();
    await request("PATCH", `${other}/prefs`, 409, { agentId: agent.agentId, expectedRevision: await revision(other) });
    await request("PATCH", `${other}/prefs`, 409, { agentId: "missing", expectedRevision: await revision(other) });
    await request("GET", `/api/v1/agents/${agent.agentId}/effective`, 409);

    await choose(chat, null);
    expect(await sent(chat, "Go on without it.")).not.toContain("RETIRED ledger");
  });

  it("finishes an interrupted message with the agent it started with, after that agent is changed and deleted", async () => {
    const agent = await createAgent("frozen", "Read the FROZEN ledger first.");
    const [{ sha256 }] = (await request<AgentRevisionPage>("GET", `/api/v1/agents/${agent.agentId}/revisions`, 200))
      .items as [{ sha256: string }];
    const chat = await createChat();
    await choose(chat, agent.agentId);
    useTool = true;
    const started = await send(chat, "Use memory.search for the release note.");
    expect(started.statusCode, started.body).toBe(200);
    const waiting = await turnIn(chat, "waiting_for_approval");
    const approvalId = waiting.toolRuns.find((run) => run.toolName === TOOL)!.approvalId!;

    await editApproach(agent, "Read the CHANGED ledger first.");
    await choose(chat, null);
    await request("POST", `/api/v1/agents/${agent.agentId}/archive`, 200, {});
    await request("DELETE", `/api/v1/agents/${agent.agentId}?mode=hard`, 200);
    await gateway.close();
    gateway = await buildApp();

    const start = provider.requests.length;
    await request("POST", "/api/v1/chat/tools/approve-repeatedly", 200, {
      sessionId: chat.split("/").at(-1),
      approvalId,
      scope: "session",
    });
    const finished = await turnIn(chat, "completed");
    expect(finished.turnId).toBe(waiting.turnId);
    const bodies = completionBodies(start).join("\n");
    expect(bodies).toContain("FROZEN ledger");
    expect(bodies).not.toContain("CHANGED ledger");

    const rows = executions(chat.split("/").at(-1)!);
    expect(rows).toEqual([
      {
        agent_id: agent.agentId,
        agent_revision: 1,
        config_sha256: sha256,
        origin: "chat",
        turn_id: waiting.turnId,
      },
    ]);
  });

  it("lists what an agent worked on from the saved records, and keeps a person's rating", async () => {
    const agent = await createAgent("busy", "Look first.");
    const chat = await createChat();
    const sessionId = chat.split("/").at(-1);
    await choose(chat, agent.agentId);
    useTool = true;
    await send(chat, "Use memory.search for the release note.");
    const waiting = await turnIn(chat, "waiting_for_approval");
    const list = async (query = "") =>
      await request<AgentActivityPage>("GET", `/api/v1/agent-activity?agentId=${agent.agentId}${query}`, 200);
    const [asking] = (await list()).items;
    expect(asking).toMatchObject({ status: "needs_you", origin: "chat", sessionId, agentName: "Agent busy" });
    const url = `/api/v1/agent-activity/${asking!.executionId.replace(":", "/")}`;
    const paused = await request<AgentRunDetail>("GET", url, 200);
    const { approvalId } = waiting.toolRuns.find((call) => call.toolName === TOOL)!;
    expect(paused.tools).toEqual([{ toolName: TOOL, status: "waiting", approval: "pending", approvalId }]);
    expect(paused).not.toHaveProperty("error");
    await request("PUT", `${url}/rating`, 409, { rating: "helpful" });
    await request("POST", `/api/v1/approvals/${approvalId}/resolve`, 200, { decision: "approve" });
    await turnIn(chat, "completed");

    const run = await request<AgentRunDetail>("GET", url, 200);
    expect(run).toMatchObject({
      status: "finished",
      request: "Use memory.search for the release note.",
      model,
      toolCalls: 1,
      approvals: 1,
      // The stand-in provider is on this computer, and reported no usage.
      costMissing: false,
      unbilled: "local",
      tools: [{ toolName: TOOL, status: "called", approval: "approved" }],
    });
    expect(run).not.toHaveProperty("costUsd");
    expect(run).not.toHaveProperty("inputTokens");
    expect(run).not.toHaveProperty("workTurnId");

    const rated = { rating: "not_helpful", note: "It missed the date." } as const;
    expect(await request("PUT", `${url}/rating`, 200, rated)).toMatchObject({ rating: rated });
    const start = provider.requests.length;
    await sent(chat, "And again.");
    expect(completionBodies(start).join()).not.toContain("missed the date");

    await request("POST", `${chat}/delegate`, 200, {
      objective: "Check the ledgers.",
      roles: [agent.roleId],
      providerId,
      model,
    });
    const page = await list();
    expect(page.items.map(({ origin, status }) => [origin, status])).toEqual([
      ["delegated", "finished"],
      ["chat", "finished"],
      ["chat", "finished"],
    ]);
    expect(page.items[0]).toMatchObject({ sessionId, assignment: expect.any(String), model });
    expect(page.totals).toMatchObject({ runs: 3, unbilledRuns: 3, tokensMissingRuns: 3, notHelpful: 1, helpful: 0 });
    expect(page.options).toMatchObject({
      agents: expect.arrayContaining([{ agentId: agent.agentId, name: "Agent busy" }]),
      models: [model, other].filter((name) => page.options!.models.includes(name)),
    });
    expect((await list("&status=failed")).items).toEqual([]);
    expect((await list("&from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z")).totals?.runs).toBe(0);
    await request("GET", "/api/v1/agent-activity?status=succeeded", 400);
    await request("GET", "/api/v1/agent-activity/turn/missing", 404);
    await request("GET", `${url}?workspaceId=elsewhere`, 404);
    await request("PUT", `${url}/rating?workspaceId=elsewhere`, 404, { rating: "helpful" });

    // The work stays on record under its role once the agent is gone.
    await request("POST", `/api/v1/agents/${agent.agentId}/archive`, 200, {});
    await request("DELETE", `/api/v1/agents/${agent.agentId}?mode=hard`, 200);
    const gone = await list();
    expect(gone.items).toHaveLength(3);
    expect(gone.items[0]).not.toHaveProperty("agentName");
    expect(gone.options?.agents).toContainEqual({ agentId: agent.agentId, name: "busy-reader (deleted)" });
  });

  async function request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    status: number,
    payload?: object,
  ) {
    const response = await inject(method, url, payload);
    expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(status);
    return (response.body ? response.json() : undefined) as T;
  }

  async function inject(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) {
    return await gateway.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, "idempotency-key": `chat-agent-${++sequence}` },
      payload,
    });
  }

  async function createAgent(roleId: string, approach: string, access?: AgentAccessInput): Promise<AgentProfileRecord> {
    return await request("POST", "/api/v1/agents", 201, {
      access,
      roleId: `${roleId}-reader`,
      name: `Agent ${roleId}`,
      title: "Reader",
      summary: "Reads ledgers.",
      defaultTools: ["fs.read"],
      specialist: { ...BUILTIN_AGENT_PROFILES[0]!.specialist, approach },
    });
  }

  async function editApproach(agent: AgentProfileRecord, approach: string): Promise<void> {
    await edit(agent, { specialist: { ...agent.specialist, approach } });
  }

  async function edit(agent: AgentProfileRecord, changes: object): Promise<AgentProfileRecord> {
    return await request("PATCH", `/api/v1/agents/${agent.agentId}`, 200, {
      ...changes,
      expectedUpdatedAt: agent.updatedAt,
    });
  }

  async function createChat(): Promise<string> {
    const { sessionId } = await request<{ sessionId: string }>("POST", "/api/v1/chat/sessions", 201, {
      title: "Agent",
    });
    return `/api/v1/chat/sessions/${sessionId}`;
  }

  async function sessionRevision(chat: string): Promise<number> {
    const { items } = await request<{ items: Array<{ sessionId: string; revision: number }> }>(
      "GET",
      "/api/v1/chat/sessions?limit=100",
      200,
    );
    return items.find(({ sessionId }) => chat.endsWith(sessionId))!.revision;
  }

  async function revision(chat: string): Promise<number> {
    return (await request<{ revision: number }>("GET", `${chat}/prefs`, 200)).revision;
  }

  async function choose(chat: string, agentId: string | null): Promise<void> {
    const saved = await request<{ agentId?: string }>("PATCH", `${chat}/prefs`, 200, {
      agentId,
      expectedRevision: await revision(chat),
    });
    expect(saved.agentId ?? null).toBe(agentId);
  }

  async function send(chat: string, content: string, options: { webMode?: string } & AgentModel = {}) {
    const input = {
      content,
      providerId,
      model,
      webMode: "off",
      memoryMode: "on",
      thinkingLevel: "off",
      speedMode: "standard",
      subagentPolicy: "off",
      ...options,
    };
    type Decision = { effectiveProviderId?: string; effectiveModel?: string };
    const { decision } = await request<{ decision: Decision }>("POST", `${chat}/route-preflight`, 200, {
      action: "send",
      ...input,
    });
    // A message has to name the route its check confirmed.
    const route = { providerId: decision.effectiveProviderId, model: decision.effectiveModel };
    return await inject("POST", `${chat}/agent-send`, { ...input, ...route, routeDecision: decision });
  }

  /** Sends a message and returns the first request the model received for it. */
  async function sent(chat: string, content: string, options?: { webMode?: string } & AgentModel): Promise<string> {
    const start = provider.requests.length;
    const response = await send(chat, content, options);
    expect(response.statusCode, response.body).toBe(200);
    const body = completionBodies(start).find((entry) => entry.includes(content));
    expect(body, "the model was asked").toBeDefined();
    return body!;
  }

  function completionBodies(start: number): string[] {
    return provider.requests
      .slice(start)
      .flatMap((entry) => (entry.path.endsWith("/completions") ? [entry.rawBody] : []));
  }

  async function turnIn(chat: string, status: string) {
    return await vi.waitFor(
      async () => {
        const turn = (await request<ChatThreadResponse>("GET", `${chat}/thread`, 200)).turns.at(-1)!;
        expect(turn.trace.status, JSON.stringify(turn.trace.failure)).toBe(status);
        return turn;
      },
      { timeout: 20_000, interval: 50 },
    );
  }

  function executions(sessionId: string) {
    const db = new DatabaseSync(path.join(root, "data", "index.db"), { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT agent_id, agent_revision, config_sha256, origin, turn_id FROM agent_executions WHERE session_id = ?",
        )
        .all(sessionId)
        .map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }

  async function writeConfig(): Promise<void> {
    const configDir = path.join(root, "config");
    await fs.mkdir(configDir);
    const config = JSON.parse(
      await fs.readFile(new URL("../../../config/goatcitadel.example.json", import.meta.url), "utf8"),
    );
    config.assistant.database.driver = "sqlite";
    config.assistant.toolApprovalMode = "approve_all";
    config.assistant.approvalExplainer.enabled = false;
    config.assistant.memory.enabled = true;
    config.toolPolicy.tools.approvalMode = "approve_all";
    config.llm = {
      activeProviderId: providerId,
      activeModel: model,
      providers: [
        {
          providerId,
          label: "Chat agent fixture",
          baseUrl: provider.baseUrl,
          apiStyle: "openai-chat-completions",
          defaultModel: model,
        },
      ],
    };
    await fs.writeFile(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
    await fs.writeFile(
      path.join(configDir, "llm-model-metadata.json"),
      JSON.stringify({
        version: 1,
        entries: Object.fromEntries(
          [model, other].map((name) => [`${providerId}/${name}`, { contextWindow: 128_000, outputTokenLimit: 16_000 }]),
        ),
      }),
    );
    for (const [key, value] of Object.entries({
      NODE_ENV: "test",
      GATEWAY_HOST: "127.0.0.1",
      GOATCITADEL_ROOT_DIR: root,
      GOATCITADEL_LOCAL_ENV_FILE: path.join(root, ".env"),
      GOATCITADEL_BACKUP_DIR: path.join(root, "backups"),
      GOATCITADEL_AUTH_MODE: "token",
      GOATCITADEL_AUTH_TOKEN: TOKEN,
      GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "false",
      GOATCITADEL_DATABASE_DRIVER: "sqlite",
      GOATCITADEL_DISABLE_SECRET_STORE: "true",
      GOATCITADEL_RATE_LIMIT_ENABLED: "false",
      GOATCITADEL_DISABLE_MAINTENANCE_SCHEDULER: "true",
      GOATCITADEL_FEATURE_DURABLE_KERNEL_V1_ENABLED: "true",
    }))
      vi.stubEnv(key, value);
  }
});
