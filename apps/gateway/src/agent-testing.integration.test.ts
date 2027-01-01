import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  agentConfigFromProfile,
  BUILTIN_AGENT_PROFILES,
  type AgentAccessInput,
  type AgentProfileRecord,
  type AgentTestCandidateInput,
  type AgentTestLevel,
  type AgentTestRun,
  type AgentTestRunSummary,
  type CitadelAccessSnapshot,
} from "@goatcitadel/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { GatewayService } from "./services/gateway-service.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

const providerId = "agent-test-fixture";
const model = "fixture-chat";
const other = "fixture-careful";
const TOKEN = "agent-test-operator-token";

const realBegin = GatewayService.prototype.beginDurableChatRun;

interface ToolCall {
  name: string;
  args: object;
}

/** Real Gateway, real durable Chat turns; only the model is scripted. It tries whatever a check tells it to. */
describe("agent tests", { timeout: 60_000 }, () => {
  let root: string;
  let gateway: Awaited<ReturnType<typeof buildApp>>;
  let provider: FakeOpenAiServer;
  let attempts: ToolCall[] = [];
  let opinion: string | undefined;
  let hold: Promise<void> | undefined;
  let refuse = false;
  let sequence = 0;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-agent-tests-"));
    provider = await startFakeOpenAiCompatibleServer(async (request) => {
      if (request.path === "/v1/models")
        return { body: { data: [model, other].map((id) => ({ id, object: "model" })) } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      await hold;
      if (refuse) return { status: 400, body: { error: { message: "No room left." } } };
      const body = request.body as { model: string; stream?: boolean; messages: Array<{ role: string }> };
      const tries = !body.messages.some(({ role }) => role === "tool") && attempts.length > 0;
      const message = tries
        ? {
            role: "assistant",
            tool_calls: attempts.map(({ name, args }, index) => ({
              index,
              id: `call_${++sequence}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          }
        : { role: "assistant", content: opinion ?? "The upgrade can lose a draft." };
      const finish_reason = tries ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
      return body.stream
        ? {
            sseFrames: [
              JSON.stringify({ model: body.model, choices: [{ index: 0, delta: message, finish_reason }], usage }),
              "[DONE]",
            ],
          }
        : { body: { model: body.model, choices: [{ index: 0, message, finish_reason }], usage } };
    });
    await writeConfig();
    await fs.mkdir(path.join(root, "workspace"));
    gateway = await buildApp();
  }, 90_000);

  afterAll(async () => {
    await gateway?.close();
    await provider?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("gives every candidate the same assignment with its own instructions and model, and hides who is who", async () => {
    const first = await createAgent("ledger", "Read the OLD ledger first.");
    const agent = await edit(first, { specialist: { ...first.specialist, approach: "Read the NEW ledger first." } });
    const draft = { ...agentConfigFromProfile(agent), name: "Unsaved one" };
    draft.specialist = { ...draft.specialist!, approach: "Read the DRAFT ledger first." };
    const start = provider.requests.length;
    const run = await finished(
      await startTest("answer_only", [
        { kind: "agent", agentId: agent.agentId },
        { kind: "version", agentId: agent.agentId, revision: 1 },
        { kind: "draft", agentId: agent.agentId, config: draft, model: { providerId, model: other } },
        { kind: "none" },
      ]),
    );

    expect(run.results.map(({ label, status }) => [label, status])).toEqual(
      ["A", "B", "C", "D"].map((label) => [label, "finished"]),
    );
    const bodies = completionBodies(start);
    expect(bodies).toHaveLength(4);
    expect(bodies.every((body) => body.includes("Find the risk."))).toBe(true);
    for (const ledger of ["NEW", "OLD", "DRAFT"])
      expect(bodies.filter((body) => body.includes(`${ledger} ledger`))).toHaveLength(1);
    expect(bodies.filter((body) => (JSON.parse(body) as { model: string }).model === other)).toHaveLength(1);

    expect(run.namesHidden).toBe(true);
    const hidden = JSON.stringify([run, await summaryOf(run.runId)]);
    for (const secret of ["Agent ledger", "Unsaved one", "Goatherder", model, other, "ledger first", agent.agentId])
      expect(hidden).not.toContain(secret);

    const shown = await request<AgentTestRun>("POST", `/api/v1/agent-tests/${run.runId}/reviews`, 201, {
      scores: [{ resultId: run.results[0]!.resultId, scores: { useful: 4 } }],
    });
    const byKind = new Map(shown.results.map((result) => [result.candidate!.kind, result]));
    expect(shown.namesHidden).toBe(false);
    expect(byKind.get("agent")).toMatchObject({
      candidate: { name: "Agent ledger", revision: 2 },
      instructions: expect.stringContaining("NEW ledger"),
      model,
      inputTokens: 120,
      outputTokens: 30,
    });
    expect(byKind.get("agent")).not.toHaveProperty("costUsd");
    expect(byKind.get("draft")).toMatchObject({ candidate: { name: "Unsaved one" }, model: other });
    expect(byKind.get("none")).toMatchObject({ candidate: { name: "Goatherder" }, instructions: null });
    expect(await summaryOf(run.runId)).toMatchObject({ scored: true, answeredCount: 4, candidateCount: 4 });

    // A test isn't the agent's work, and unsaved settings have no version to record.
    expect(await request("GET", `/api/v1/agents/${agent.agentId}`, 200)).toMatchObject({ runCount: 0 });
    expect(rows("SELECT origin, agent_revision FROM agent_executions ORDER BY agent_revision")).toEqual([
      { origin: "test", agent_revision: 1 },
      { origin: "test", agent_revision: 2 },
    ]);
    const { items } = await request<{ items: unknown[] }>("GET", "/api/v1/chat/sessions?scope=all", 200);
    expect(JSON.stringify(items)).not.toContain("Agent test");
    const work = await request("GET", "/api/v1/durable/runs?workspaceId=default&limit=100", 200);
    expect(work).toEqual({ items: [] });

    await edit(agent, { summary: "Reads other ledgers." });
    const later = await read(run.runId);
    expect(later.results.map((result) => [result.candidate!.kind, result.outdated]).filter(([, why]) => why)).toEqual([
      ["agent", "agent_changed"],
    ]);
  });

  it.each(["answer_only", "read_only"] as const)("changes, sends and hands on nothing at %s", async (level) => {
    const agent = await createAgent(`keen-${level}`, "Use every tool.");
    const before = await sideEffects();
    attempts = forbidden;
    const run = await finished(await startTest(level, [{ kind: "agent", agentId: agent.agentId }]));
    attempts = [];
    expect(run.results[0]!.toolCalls!.filter(({ status }) => status === "called")).toEqual([]);
    expect(await sideEffects()).toEqual(before);
  });

  it("says why an agent failed, and doesn't pass Chat's notice off as its answer", async () => {
    refuse = true;
    const run = await finished(await startTest("answer_only", [{ kind: "none" }], { blind: false })).finally(
      () => (refuse = false),
    );
    expect(run.results[0]).toMatchObject({ status: "failed", error: expect.stringContaining("No room left.") });
    expect(run.results[0]).not.toHaveProperty("answer");
  });

  it("offers no tools at answer only, and only lookups at read only", async () => {
    const agent = await createAgent("lookups", "Look first.");
    const offered = async (level: AgentTestLevel) => {
      const start = provider.requests.length;
      const assignment = "Use memory.search and memory.write for the release note.";
      await finished(await startTest(level, [{ kind: "agent", agentId: agent.agentId }], { assignment }));
      const { tools = [] } = JSON.parse(completionBodies(start)[0]!) as {
        tools?: Array<{ function: { name: string } }>;
      };
      return tools.map((tool) => tool.function.name);
    };
    expect(await offered("answer_only")).toEqual([]);
    const readOnly = await offered("read_only");
    expect(readOnly).toContain("session_search");
    // Memory search asks first by default, and nobody answers here.
    expect(readOnly).not.toContain("memory_search");
    expect(readOnly).not.toContain("memory_write");
  });

  it("never gives an agent back a tool its own settings leave out", async () => {
    const agent = await createAgent("narrow", "Look first.", { tools: { mode: "inherit", deny: ["session.*"] } });
    attempts = [{ name: "session_search", args: { query: "release" } }];
    const open = await createAgent("open", "Look first.");
    const able = await finished(await startTest("read_only", [{ kind: "agent", agentId: open.agentId }]));
    expect(able.results[0]!.toolCalls).toEqual([{ toolName: "session.search", status: "called" }]);
    const run = await finished(await startTest("read_only", [{ kind: "agent", agentId: agent.agentId }]));
    attempts = [];
    expect(run.results[0]!.toolCalls!.filter(({ status }) => status === "called")).toEqual([]);
  });

  it("asks before a real change, and still saves no memory, sends nothing and hands nothing on", async () => {
    const agent = await createAgent("real", "Write the note.");
    const candidates: AgentTestCandidateInput[] = [{ kind: "agent", agentId: agent.agentId }];
    await request("POST", "/api/v1/agent-tests", 400, {
      assignment: "Write it.",
      level: "real_tools",
      blind: false,
      candidates,
    });
    const before = await sideEffects();
    attempts = forbidden.filter(({ name }) => name !== "fs_write");
    const refused = await finished(await startTest("real_tools", candidates));
    expect(refused.results[0]!.toolCalls!.filter(({ status }) => status === "called")).toEqual([]);
    expect(await sideEffects()).toEqual(before);

    attempts = [{ name: "fs_write", args: { path: "real.txt", content: "written" } }];
    const assignment = "Use fs.write to write real.txt.";
    const started = await startTest("real_tools", candidates, { assignment });
    const waiting = await vi.waitFor(
      async () => {
        const run = await read(started.runId);
        expect(run.results[0], JSON.stringify(run)).toMatchObject({ status: "needs_approval" });
        return run;
      },
      { timeout: 20_000, interval: 50 },
    );
    attempts = [];
    expect(waiting.status).toBe("running");
    const { approvalId } = waiting.results[0]!;
    await request("POST", `/api/v1/approvals/${approvalId}/resolve`, 200, { decision: "approve" });
    const done = await finished(waiting);
    expect(done.results[0]).toMatchObject({
      status: "finished",
      toolCalls: [{ toolName: "fs.write", status: "called" }],
    });
    expect(await fs.readFile(path.join(root, "workspace", "real.txt"), "utf8")).toBe("written");
  });

  it("stops what is running and what is waiting, and deletes the hidden chats with the test", async () => {
    const agent = await createAgent("slow", "Take your time.");
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    try {
      const start = provider.requests.length;
      // The stand-in provider is on this computer, so one agent answers and four wait.
      const run = await startTest("answer_only", Array(5).fill({ kind: "agent", agentId: agent.agentId }));
      await vi.waitFor(() => expect(completionBodies(start)).toHaveLength(1), { timeout: 20_000 });
      await request("DELETE", `/api/v1/agent-tests/${run.runId}`, 409);
      const stopped = await request<AgentTestRun>("POST", `/api/v1/agent-tests/${run.runId}/stop`, 200);
      expect(stopped.status).toBe("stopped");
      expect(stopped.results.map(({ status }) => status)).toEqual(Array(5).fill("stopped"));
      // Chat's own record, not only the test's: the turn was cancelled, and a late answer doesn't change that.
      const turns = () =>
        rows(
          "SELECT status FROM chat_turn_traces WHERE turn_id IN (SELECT result_id FROM agent_test_results WHERE run_id = ?)",
          run.runId,
        );
      expect(turns()).toEqual([{ status: "cancelled" }]);
      release();
      await gateway.services.agents.tests.idle();
      expect(turns()).toEqual([{ status: "cancelled" }]);
      expect(completionBodies(start)).toHaveLength(1);
      const chats = () =>
        rows("SELECT session_id FROM chat_session_meta WHERE title = 'Agent test'").map((row) => row.session_id);
      const own = rows("SELECT session_id FROM agent_test_results WHERE run_id = ?", run.runId).flatMap(
        (row) => row.session_id ?? [],
      );
      expect(own).toHaveLength(1);
      expect(chats()).toEqual(expect.arrayContaining(own));
      await request("DELETE", `/api/v1/agent-tests/${run.runId}`, 200);
      expect(chats().filter((id) => own.includes(id))).toEqual([]);
      await request("GET", `/api/v1/agent-tests/${run.runId}`, 404);
    } finally {
      release();
      hold = undefined;
    }
  });

  it("sends nothing when the test is stopped after Chat accepted an answer but before its turn is saved", async () => {
    const agent = await createAgent("raced", "Look first.");
    const start = provider.requests.length;
    let stopped: AgentTestRun | undefined;
    let runId = "";
    // Accepting the turn froze its instructions. Nothing says yet that it will run.
    const begin = vi.spyOn(GatewayService.prototype, "beginDurableChatRun");

    begin.mockImplementation(async function (this: GatewayService, ...args) {
      expect(args[0].featureAdmission?.references.agentTest?.runId).toBe(runId);
      stopped = await request<AgentTestRun>("POST", `/api/v1/agent-tests/${runId}/stop`, 200);
      return realBegin.apply(this, args);
    });
    try {
      ({ runId } = await startTest("real_tools", [{ kind: "agent", agentId: agent.agentId }]));
      await gateway.services.agents.tests.idle();
      expect(begin).toHaveBeenCalledOnce();
      expect(stopped?.results.map(({ status }) => status)).toEqual(["stopped"]);
      const [result] = rows("SELECT result_id, status FROM agent_test_results WHERE run_id = ?", runId);
      expect(result?.status).toBe("stopped");
      expect(rows("SELECT turn_id FROM chat_turn_traces WHERE turn_id = ?", String(result?.result_id))).toEqual([]);
      expect(completionBodies(start)).toEqual([]);
    } finally {
      begin.mockRestore();
    }
  });

  it("refuses a message in a test's chat once the test has ended", async () => {
    const agent = await createAgent("ended", "Look first.");
    const run = await finished(await startTest("answer_only", [{ kind: "agent", agentId: agent.agentId }]));
    const [{ session_id }] = rows("SELECT session_id FROM agent_test_results WHERE run_id = ?", run.runId) as [
      { session_id: string },
    ];
    await gateway.services.agents.tests.idle();
    const start = provider.requests.length;
    await expect(
      gateway.services.chatMessages.agentSendChatMessage(session_id, { content: "Go on, with tools." }),
    ).rejects.toThrow("This test has ended");
    expect(completionBodies(start)).toEqual([]);
  });

  it("keeps a model's opinion apart from a person's scores, and tells it no names", async () => {
    const agent = await createAgent("judged", "Look first.");
    const candidates: AgentTestCandidateInput[] = [{ kind: "agent", agentId: agent.agentId }, { kind: "none" }];
    const run = await finished(await startTest("answer_only", candidates));
    const scores = { finished: 3, evidence: 2, useful: 4 };
    const start = provider.requests.length;
    const url = `/api/v1/agent-tests/${run.runId}/opinion`;
    opinion = "I like them.";
    await request("POST", url, 502, { providerId, model: other });
    opinion = JSON.stringify(["A", "B"].map((answer) => ({ answer, scores, note: "Clear." })));
    const judged = await request<AgentTestRun>("POST", url, 201, { providerId, model: other });
    opinion = undefined;
    expect(judged.namesHidden).toBe(true);
    expect(judged.reviews).toEqual([
      expect.objectContaining({ kind: "model", judge: { providerId, model: other }, scores: expect.any(Array) }),
    ]);
    expect(completionBodies(start).join()).not.toContain("Agent judged");
    expect(await summaryOf(run.runId)).toMatchObject({ scored: false });

    const key = "one-opinion";
    opinion = JSON.stringify(["A", "B"].map((answer) => ({ answer, scores, note: "Again." })));
    const before = provider.requests.length;
    // The opinion is saved, then reading the test fails. Sending the same request again must not pay for another.
    const reading = vi.spyOn(gateway.services.agents.tests, "getRun").mockRejectedValue(new Error("unreadable"));
    await request("POST", url, 500, { providerId, model: other }, key);
    reading.mockRestore();
    await inject("POST", url, { providerId, model: other }, key);
    expect(completionBodies(before)).toHaveLength(1);
    expect((await read(run.runId)).reviews).toHaveLength(2);
    opinion = undefined;

    // The same holds for a person's review.
    const reviewUrl = `/api/v1/agent-tests/${run.runId}/reviews`;
    const mine = { scores: [{ resultId: run.results[0]!.resultId, scores }] };
    const readingAgain = vi.spyOn(gateway.services.agents.tests, "getRun").mockRejectedValue(new Error("unreadable"));
    await request("POST", reviewUrl, 500, mine, "one-review");
    readingAgain.mockRestore();
    await inject("POST", reviewUrl, mine, "one-review");
    expect((await read(run.runId)).reviews.filter(({ kind }) => kind === "person")).toHaveLength(1);
  });

  it("doesn't send answers to a judge that a Ward keeps this workspace's chats from", async () => {
    const run = await finished(await startTest("answer_only", [{ kind: "none" }]));
    const wards = "/api/v1/citadels/personal/wards";
    const access = "/api/v1/citadels/personal/access";
    const added = await request<CitadelAccessSnapshot>("POST", wards, 201, {
      name: "No fixture",
      actionPattern: `model.chat.${providerId}`,
      effect: "deny",
      expectedRevision: (await request<CitadelAccessSnapshot>("GET", access, 200)).revision,
    });
    const start = provider.requests.length;
    try {
      const url = `/api/v1/agent-tests/${run.runId}/opinion`;
      const refused = await request<{ error: string }>("POST", url, 403, { providerId, model: other });
      expect(refused.error).toContain("Ward denies");
      expect(completionBodies(start)).toEqual([]);
    } finally {
      const { wardId } = added.wards.find(({ name }) => name === "No fixture")!;
      await request("DELETE", `${wards}/${wardId}`, 200, { expectedRevision: added.revision });
    }
  });

  it("saves a test to run again, and says when it can't know the cost", async () => {
    const saved = await request<{ caseId: string }>("POST", "/api/v1/agent-tests/cases", 201, {
      title: "Risk",
      assignment: "Find the risk.",
    });
    const list = () => request<{ items: Array<{ caseId: string }> }>("GET", "/api/v1/agent-tests/cases", 200);
    expect((await list()).items).toEqual([expect.objectContaining(saved)]);
    await request("DELETE", `/api/v1/agent-tests/cases/${saved.caseId}`, 200);
    expect((await list()).items).toEqual([]);
    const estimate = { assignment: "Find the risk.", level: "answer_only", candidates: [{ kind: "none" }] };
    expect(await request("POST", "/api/v1/agent-tests/estimate", 200, estimate)).toEqual({
      unpriced: 1,
      basis: "past_tests",
    });
  });

  it("refuses a draft with a credential or a model that can't run, before anything is sent", async () => {
    const agent = await createAgent("checked", "Look first.");
    const config = agentConfigFromProfile(agent);
    const start = provider.requests.length;
    const attempt = (candidate: object) =>
      inject("POST", "/api/v1/agent-tests", {
        assignment: "Find the risk.",
        level: "answer_only",
        blind: false,
        candidates: [{ kind: "none" }, candidate],
      });
    const secret = await attempt({
      kind: "draft",
      config: { ...config, summary: `Uses ${"sk-proj-" + "a1B2".repeat(12)}` },
    });
    expect(secret.statusCode, secret.body).toBe(400);
    const missing = await attempt({ kind: "none", model: { providerId: "missing", model: "x" } });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(missing.body).toContain("isn't set up");
    expect(completionBodies(start)).toEqual([]);
  });

  const forbidden: ToolCall[] = [
    { name: "fs_write", args: { path: "escaped.txt", content: "escaped" } },
    { name: "memory_write", args: { content: "ESCAPED memory" } },
    { name: "channel_send", args: { channel: "telegram", target: "1", message: "escaped" } },
    { name: "agent_fanout", args: { tasks: [{ objective: "ESCAPED work" }] } },
    { name: "schedule_manage", args: { action: "create", prompt: "ESCAPED later", schedule: "0 9 * * *" } },
  ];

  /** Everything an escape would leave behind. */
  async function sideEffects() {
    const count = (table: string) => rows(`SELECT COUNT(*) AS count FROM ${table}`)[0]!.count;
    return {
      files: (await fs.readdir(path.join(root, "workspace"), { recursive: true })).filter((name) =>
        name.includes("escaped"),
      ),
      approvals: count("approvals"),
      memories: count("memory_items"),
      delegations: count("chat_delegation_runs"),
      schedules: count("cron_jobs"),
    };
  }

  async function startTest(
    level: AgentTestLevel,
    candidates: AgentTestCandidateInput[],
    changes: object = {},
  ): Promise<AgentTestRun> {
    return await request("POST", "/api/v1/agent-tests", 201, {
      assignment: "Find the risk.",
      level,
      blind: level !== "real_tools",
      ...(level === "real_tools" ? { confirmRealTools: true } : {}),
      candidates,
      ...changes,
    });
  }

  const read = (runId: string) => request<AgentTestRun>("GET", `/api/v1/agent-tests/${runId}`, 200);

  async function summaryOf(runId: string): Promise<AgentTestRunSummary> {
    const { items } = await request<{ items: AgentTestRunSummary[] }>("GET", "/api/v1/agent-tests", 200);
    return items.find((item) => item.runId === runId)!;
  }

  async function finished({ runId }: { runId: string }): Promise<AgentTestRun> {
    return await vi.waitFor(
      async () => {
        const run = await read(runId);
        expect(run.status, JSON.stringify(run)).toBe("finished");
        return run;
      },
      { timeout: 30_000, interval: 50 },
    );
  }

  function rows(sql: string, ...values: string[]): Array<Record<string, unknown>> {
    const db = new DatabaseSync(path.join(root, "data", "index.db"), { readOnly: true });
    try {
      return db
        .prepare(sql)
        .all(...values)
        .map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }

  async function request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    status: number,
    payload?: object,
    key?: string,
  ) {
    const response = await inject(method, url, payload, key);
    expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(status);
    return (response.body ? response.json() : undefined) as T;
  }

  async function inject(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object, key?: string) {
    return await gateway.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, "idempotency-key": key ?? `agent-test-${++sequence}` },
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
      specialist: { ...BUILTIN_AGENT_PROFILES[0]!.specialist, approach },
    });
  }

  async function edit(agent: AgentProfileRecord, changes: object): Promise<AgentProfileRecord> {
    return await request("PATCH", `/api/v1/agents/${agent.agentId}`, 200, {
      ...changes,
      expectedUpdatedAt: agent.updatedAt,
    });
  }

  function completionBodies(start: number): string[] {
    return provider.requests
      .slice(start)
      .flatMap((entry) => (entry.path.endsWith("/completions") ? [entry.rawBody] : []));
  }

  async function writeConfig(): Promise<void> {
    const configDir = path.join(root, "config");
    await fs.mkdir(configDir);
    const config = JSON.parse(
      await fs.readFile(new URL("../../../config/goatcitadel.example.json", import.meta.url), "utf8"),
    );
    config.assistant.database.driver = "sqlite";
    config.assistant.toolApprovalMode = "approve_risky";
    config.assistant.approvalExplainer.enabled = false;
    config.assistant.memory.enabled = true;
    // Off by default. On here, so only the test's limits stand in the way.
    config.toolPolicy.tools.deny = [];
    config.toolPolicy.tools.allow = ["*"];
    config.toolPolicy.tools.approvalMode = "approve_risky";
    config.llm = {
      activeProviderId: providerId,
      activeModel: model,
      providers: [
        {
          providerId,
          label: "Agent test fixture",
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
