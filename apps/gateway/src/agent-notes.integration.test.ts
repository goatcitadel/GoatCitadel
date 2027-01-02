import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_AGENT_PROFILES,
  type AgentAccessInput,
  type AgentNotePage,
  type AgentProfileRecord,
  type ChatDelegateResponse,
  type ChatThreadResponse,
} from "@goatcitadel/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

const providerId = "agent-notes-fixture";
const model = "fixture-notes";
const other = "fixture-spare";
const TOKEN = "agent-notes-test-operator-token";
/** Text that may only ever reach the agent that saved it. */
const SECRET = "the heron flies at dawn";
const OWN: AgentAccessInput = { memory: "own" };

interface Call {
  tool: string;
  args: object;
}

/** The model is a script, so every check reads what the Gateway did with a call and what the model got back. */
describe("an agent's own notes", { timeout: 60_000 }, () => {
  let root: string;
  let gateway: Awaited<ReturnType<typeof buildApp>>;
  let provider: FakeOpenAiServer;
  let next: Call | undefined;
  let sequence = 0;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-agent-notes-"));
    provider = await startFakeOpenAiCompatibleServer((incoming) => {
      if (incoming.path === "/v1/models")
        return { body: { data: [model, other].map((id) => ({ id, object: "model" })) } };
      if (incoming.path !== "/v1/chat/completions") return { status: 404 };
      const body = incoming.body as { stream?: boolean; tools?: unknown[] };
      const call = body.tools?.length ? next : undefined;
      if (call) next = undefined;
      const message = call
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${++sequence}`,
                type: "function",
                function: { name: call.tool.replace(".", "_"), arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : { role: "assistant", content: "Finished." };
      const finish_reason = call ? "tool_calls" : "stop";
      return body.stream
        ? { sseFrames: [JSON.stringify({ model, choices: [{ index: 0, delta: message, finish_reason }] }), "[DONE]"] }
        : { body: { model, choices: [{ index: 0, message, finish_reason }] } };
    });
    await writeConfig();
    gateway = await buildApp();
  }, 90_000);

  beforeEach(() => {
    next = undefined;
  });

  afterAll(async () => {
    await gateway?.close();
    await provider?.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("saves after approval, and only the same agent in the same project finds it again", async () => {
    const [keeper, second, plain] = [
      await createAgent("keeper", OWN),
      await createAgent("second", OWN),
      await createAgent("plain"),
    ];
    const chat = await chatWith(keeper);
    await saveNote(chat);
    const [note, ...rest] = await notesOf(keeper);
    expect(rest).toEqual([]);
    expect(note).toMatchObject({ agentId: keeper, title: "Heron", content: SECRET, sourceChatTitle: "Notes" });

    expect(await search(await chatWith(keeper))).toContain(SECRET);
    expect(await search(await chatWith(second))).not.toContain(SECRET);
    expect(await search(await chatWith(plain))).not.toContain(SECRET);
    expect(await search(await chatWith(null))).not.toContain(SECRET);

    const project = await request<{ projectId: string }>("POST", "/api/v1/chat/projects", 201, {
      workspaceId: "default",
      name: "Birds",
      workspacePath: "birds",
    });
    const inProject = await chatWith(keeper);
    await request("POST", `${inProject}/project`, 200, {
      projectId: project.projectId,
      expectedRevision: await sessionRevision(inProject),
    });
    expect(await search(inProject)).not.toContain(SECRET);

    // Nobody is asked to approve a save that could only be refused.
    const before = (await notesOf(second)).length;
    await choose(chat, second);
    const turn = await sendAndRun(chat, "Please remember this.", {
      tool: "memory.write",
      args: { title: "Taken", content: SECRET },
    });
    expect(ran(turn, "memory.write")).toBe(false);
    expect(turn.toolRuns.filter((run) => run.toolName === "memory.write" && run.approvalId)).toEqual([]);
    expect(await notesOf(second)).toHaveLength(before);
  });

  it("keeps the chat where an agent used its notes out of shared memory and other chats", async () => {
    const keeper = await createAgent("keeper", OWN);
    const chat = await chatWith(keeper);
    await saveNote(chat);
    await choose(chat, null);
    // The next answer has no agent, but everything said so far is in front of it.
    const turn = await sendAndRun(chat, "Please remember this for everyone.", {
      tool: "memory.write",
      args: { title: "Shared", content: SECRET },
    });
    expect(ran(turn, "memory.write")).toBe(false);
    expect(turn.trace.memoryMode).toBe("read_only");

    // Two chats say the same word. Only the one without an agent's notes may turn up elsewhere.
    await sendAndRun(chat, "The kingfisher belongs to the private chat.");
    // A worker gets text from that chat, so its own chat is as private.
    const delegated = await request<ChatDelegateResponse>("POST", `${chat}/delegate`, 200, {
      objective: "Check that the kingfisher belongs to the private chat.",
      roles: ["coder"],
      providerId,
      model,
    });
    const [step] = delegated.steps;
    expect(step?.status, JSON.stringify(delegated)).toBe("completed");
    const worker = await inject("GET", `/api/v1/chat/sessions/${step!.childSessionId}/messages`);
    expect(worker.body).toContain("belongs to the private chat");
    await sendAndRun(await chatWith(null), "The kingfisher belongs to the open chat.");
    const looked = await sendAndRun(await chatWith(null), "What did I say before?", {
      tool: "session.search",
      args: { query: "kingfisher", scope: "prior" },
    });
    expect(ran(looked, "session.search"), JSON.stringify(looked.toolRuns)).toBe(true);
    expect(lastRequest()).toContain("belongs to the open chat");
    expect(lastRequest()).not.toContain("belongs to the private chat");

    const fork = await request<{ session: { sessionId: string } }>(
      "POST",
      `${chat}/turns/${turn.turnId}/fork`,
      201,
      {},
    );
    const copied = await sendAndRun(`/api/v1/chat/sessions/${fork.session.sessionId}`, "And here?");
    expect(copied.trace.memoryMode).toBe("read_only");
  });

  it("changes a note it has read, once that is approved, and refuses one too long before asking", async () => {
    const keeper = await createAgent("keeper", OWN);
    const chat = await chatWith(keeper);
    await saveNote(chat);
    const [note] = await notesOf(keeper);
    const upsert = (content: string) =>
      sendAndRun(chat, "Please remember this instead.", {
        tool: "memory.upsert",
        args: { title: "Heron", content, expectedItemId: note!.noteId, expectedSourceHash: note!.sourceHash },
      });
    const refused = await upsert("a".repeat(65_537));
    expect(refused.toolRuns.filter((run) => run.toolName === "memory.upsert" && run.approvalId)).toEqual([]);
    const changed = await upsert("the heron flies at dusk");
    expect(ran(changed, "memory.upsert"), JSON.stringify(changed.toolRuns)).toBe(true);
    expect((await notesOf(keeper)).map(({ noteId, content }) => [noteId, content])).toEqual([
      [note!.noteId, "the heron flies at dusk"],
    ]);
  });

  it("refuses an owner a caller names, in a tool call from outside Chat", async () => {
    const keeper = await createAgent("keeper", OWN);
    const chat = await chatWith(keeper);
    await saveNote(chat);
    const response = await inject("POST", "/api/v1/tools/invoke", {
      toolName: "memory.search",
      args: { query: "heron" },
      agentId: keeper,
      sessionId: chat.split("/").at(-1),
      policyContext: {
        memoryOwnerAgentId: keeper,
        agentCeiling: { version: 1, layers: [{ source: "x", memory: "own", memoryOwner: keeper }] },
      },
    });
    expect(response.body).not.toContain(SECRET);
  });

  it("lets the operator delete a note, and deletes them all with the agent", async () => {
    const keeper = await createAgent("keeper", OWN);
    await saveNote(await chatWith(keeper));
    await saveNote(await chatWith(keeper), "Second");
    const [first] = await notesOf(keeper);
    const url = `/api/v1/agents/${keeper}/notes/${first!.noteId}`;
    await request("DELETE", `${url}?workspaceId=elsewhere`, 404);
    await request("DELETE", `${url}?workspaceId=bad/name`, 400);
    await request("DELETE", `${url}?workspaceId=default`, 200);
    await request("DELETE", `${url}?workspaceId=default`, 404);
    expect(await notesOf(keeper)).toHaveLength(1);
    await request("DELETE", `/api/v1/agents/${keeper}?mode=hard`, 200);
    expect(await notesOf(keeper)).toEqual([]);
  });

  async function saveNote(chat: string, title = "Heron"): Promise<void> {
    const turn = await sendAndRun(chat, "Please remember this.", {
      tool: "memory.write",
      args: { title, content: SECRET },
    });
    expect(ran(turn, "memory.write"), JSON.stringify(turn.toolRuns)).toBe(true);
  }

  /** What the model received after it searched. */
  async function search(chat: string): Promise<string> {
    const turn = await sendAndRun(chat, "Look for it with memory.search.", {
      tool: "memory.search",
      args: { query: "heron" },
    });
    expect(ran(turn, "memory.search"), JSON.stringify(turn.toolRuns)).toBe(true);
    return lastRequest();
  }

  const ran = (turn: ChatThreadResponse["turns"][number], tool: string) =>
    turn.toolRuns.some((run) => run.toolName === tool && run.status === "executed");

  /** Approves whatever the turn asks for, so a check never passes because a tool was still waiting. */
  async function sendAndRun(chat: string, content: string, call?: Call) {
    next = call;
    await send(chat, content);
    const approved = new Set<string>();
    return await vi.waitFor(
      async () => {
        const turn = (await request<ChatThreadResponse>("GET", `${chat}/thread`, 200)).turns.at(-1)!;
        const waiting = turn.toolRuns.find((run) => run.status === "approval_required" && run.approvalId)?.approvalId;
        if (waiting && !approved.has(waiting)) {
          approved.add(waiting);
          await request("POST", `/api/v1/approvals/${waiting}/resolve`, 200, { decision: "approve" });
        }
        expect(["completed", "partial", "failed"]).toContain(turn.trace.status);
        return turn;
      },
      { timeout: 20_000, interval: 50 },
    );
  }

  /** The newest request that carries a tool's result. Background calls also reach this model, so the last one may not. */
  const lastRequest = () =>
    provider.requests
      .filter((entry) => entry.path.endsWith("/completions") && entry.rawBody.includes('"role":"tool"'))
      .at(-1)?.rawBody ?? "";

  const notesOf = async (agentId: string) =>
    (await request<AgentNotePage>("GET", `/api/v1/agents/${agentId}/notes?workspaceId=default`, 200)).items;

  async function chatWith(agentId: string | null): Promise<string> {
    const chat = await createChat();
    if (agentId) await choose(chat, agentId);
    return chat;
  }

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
      headers: { authorization: `Bearer ${TOKEN}`, "idempotency-key": `agent-notes-${++sequence}` },
      payload,
    });
  }

  async function createAgent(name: string, access?: AgentAccessInput): Promise<string> {
    const agent = await request<AgentProfileRecord>("POST", "/api/v1/agents", 201, {
      access,
      roleId: `${name}-${++sequence}`,
      name,
      title: "Keeper",
      summary: "Keeps notes.",
      specialist: BUILTIN_AGENT_PROFILES[0]!.specialist,
    });
    return agent.agentId;
  }

  async function createChat(): Promise<string> {
    const { sessionId } = await request<{ sessionId: string }>("POST", "/api/v1/chat/sessions", 201, {
      title: "Notes",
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

  async function send(chat: string, content: string) {
    const input = {
      content,
      providerId,
      model,
      webMode: "off",
      memoryMode: "on",
      thinkingLevel: "off",
      speedMode: "standard",
      subagentPolicy: "off",
    };
    type Decision = { effectiveProviderId?: string; effectiveModel?: string };
    const { decision } = await request<{ decision: Decision }>("POST", `${chat}/route-preflight`, 200, {
      action: "send",
      ...input,
    });
    // A message has to name the route its check confirmed.
    const route = { providerId: decision.effectiveProviderId, model: decision.effectiveModel };
    const response = await inject("POST", `${chat}/agent-send`, { ...input, ...route, routeDecision: decision });
    expect(response.statusCode, response.body).toBe(200);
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
    config.toolPolicy.tools.approvalMode = "approve_risky";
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
