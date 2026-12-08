import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ApprovalRequest, ChatThreadResponse, ToolGrantRecord } from "@goatcitadel/contracts";
import { expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { startFakeOpenAiCompatibleServer } from "./test/fake-openai-server.js";

const providerId = "approval-restart-fixture";
const model = "fixture-chat";
const toolName = "memory.search";

it("keeps Chat allowance scopes and revocations effective across Gateway restarts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-chat-approval-restart-"));
  let gateway: Awaited<ReturnType<typeof buildApp>> | undefined;
  let provider: Awaited<ReturnType<typeof startFakeOpenAiCompatibleServer>> | undefined;
  let nextQuery: string | undefined;
  let sequence = 0;

  async function request<T>(method: "GET" | "POST", url: string, status: number, payload?: Record<string, unknown>) {
    if (!gateway) throw new Error("The disposable Gateway is stopped.");
    const response = await gateway.inject({
      method,
      url,
      headers: {
        authorization: "Bearer allowance-restart-test-operator-token",
        "idempotency-key": `allowance-${++sequence}`,
      },
      payload,
    });
    expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(status);
    return response.json<T>();
  }

  async function restartGateway() {
    await gateway?.close();
    gateway = undefined;
    gateway = await buildApp();
    await request("GET", "/livez", 200);
  }

  async function createChat(workspaceId: string, title: string) {
    const { sessionId } = await request<{ sessionId: string }>("POST", "/api/v1/chat/sessions", 201, {
      workspaceId,
      title,
    });
    return { sessionId, workspaceId, url: `/api/v1/chat/sessions/${sessionId}` };
  }
  type Chat = Awaited<ReturnType<typeof createChat>>;
  type Turn = ChatThreadResponse["turns"][number];

  async function readTurn(
    chat: Chat,
    content: string,
    expected: "waiting_for_approval" | "completed",
    resuming = false,
  ) {
    const turn = await vi.waitFor(
      async () => {
        const thread = await request<ChatThreadResponse>("GET", chat.url + "/thread", 200);
        const current = thread.turns.find(({ userMessage }) => userMessage?.content === content);
        expect(current, content).toBeDefined();
        const state = current!.trace.status;
        if (state === "waiting_for_approval" && !resuming) return current!;
        expect(["completed", "failed", "partial", "cancelled"], JSON.stringify(current!.trace.failure)).toContain(
          state,
        );
        return current!;
      },
      { timeout: 15_000, interval: 50 },
    );
    expect(turn.trace.status, content + " · " + JSON.stringify(turn.trace.failure)).toBe(expected);
    return turn;
  }

  async function search(chat: Chat, label: string, expected: "waiting_for_approval" | "completed") {
    const content = `Use memory.search for the disposable test note: ${label}.`;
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
    nextQuery = label;
    const { decision } = await request<{ decision: unknown }>("POST", chat.url + "/route-preflight", 200, {
      action: "send",
      ...input,
    });
    await request("POST", chat.url + "/agent-send", 200, { ...input, routeDecision: decision });
    const turn = await readTurn(chat, content, expected);
    const tool = turn.toolRuns.find((run) => run.toolName === toolName);
    if (expected === "completed") {
      expect(tool, label).toMatchObject({ status: "executed" });
      expect(tool?.approvalId, label).toBeUndefined();
      return { content, turn };
    }
    expect(tool, label).toMatchObject({ status: "approval_required", approvalId: expect.any(String) });
    const approvalId = tool!.approvalId!;
    const approval = await request<ApprovalRequest>(
      "GET",
      `/api/v1/approvals/${approvalId}?workspaceId=${chat.workspaceId}`,
      200,
    );
    expect(approval).toMatchObject({
      status: "pending",
      linkage: {
        toolName,
        actionType: "tool.invoke",
        sessionId: chat.sessionId,
        workspaceId: chat.workspaceId,
        turnId: turn.turnId,
      },
    });
    return { approvalId, content, turn };
  }

  async function approve(
    chat: Chat,
    pending: { content: string; turn: Turn; approvalId?: string },
    scope: "session" | "workspace",
  ) {
    const { grant } = await request<{ grant: ToolGrantRecord }>("POST", "/api/v1/chat/tools/approve-repeatedly", 200, {
      sessionId: chat.sessionId,
      approvalId: pending.approvalId,
      scope,
    });
    expect(grant).toMatchObject({
      toolPattern: toolName,
      grantType: scope === "session" ? "persistent" : "ttl",
      decision: "allow",
      scope,
      scopeRef: scope === "session" ? chat.sessionId : chat.workspaceId,
      sourceApprovalId: pending.approvalId,
    });
    const days = (Date.parse(grant.expiresAt ?? "") - Date.parse(grant.createdAt)) / 86_400_000;
    if (scope === "workspace") expect(days).toBeCloseTo(30, 2);
    else expect(grant.expiresAt).toBeUndefined();
    const resumed = await readTurn(chat, pending.content, "completed", true);
    expect(resumed.turnId).toBe(pending.turn.turnId);
    expect(resumed.toolRuns.find((run) => run.toolName === toolName)?.status).toBe("executed");
    return grant;
  }

  async function readGrant(grant: ToolGrantRecord) {
    const { items } = await request<{ items: ToolGrantRecord[] }>(
      "GET",
      "/api/v1/tools/grants?" + new URLSearchParams({ scope: grant.scope, scopeRef: grant.scopeRef }),
      200,
    );
    const record = items.find(({ grantId }) => grantId === grant.grantId);
    expect(record).toMatchObject({ grantId: grant.grantId, scope: grant.scope, scopeRef: grant.scopeRef });
    return record!;
  }

  async function revoke(grant: ToolGrantRecord) {
    const receipt = await request("POST", `/api/v1/tools/grants/${grant.grantId}/revoke`, 200);
    expect(receipt).toMatchObject({ revoked: true, grantId: grant.grantId });
    const record = await readGrant(grant);
    expect(record.revokedAt).toEqual(expect.any(String));
    return record.revokedAt;
  }

  try {
    provider = await startFakeOpenAiCompatibleServer((request) => {
      if (request.path === "/v1/models") return { body: { data: [{ id: model, object: "model" }] } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as { stream?: boolean; tools?: Array<{ function: { name: string } }> };
      const tool = body.tools?.find(({ function: tool }) => tool.name === "memory_search");
      const query = tool && nextQuery;
      const content = "Disposable memory search finished.";
      const toolCalls = query
        ? [
            {
              index: 0,
              id: `call_allowance_${sequence}`,
              type: "function",
              function: { name: tool!.function.name, arguments: JSON.stringify({ query }) },
            },
          ]
        : undefined;
      if (toolCalls) nextQuery = undefined;
      const message = toolCalls ? { role: "assistant", tool_calls: toolCalls } : { role: "assistant", content };
      const finish_reason = toolCalls ? "tool_calls" : "stop";
      return body.stream
        ? { sseFrames: [JSON.stringify({ model, choices: [{ index: 0, delta: message, finish_reason }] }), "[DONE]"] }
        : { body: { model, choices: [{ index: 0, message, finish_reason }] } };
    });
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
          label: "Approval restart fixture",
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
        entries: { [`${providerId}/${model}`]: { contextWindow: 128_000, outputTokenLimit: 16_000 } },
      }),
    );
    for (const [key, value] of Object.entries({
      NODE_ENV: "test",
      GATEWAY_HOST: "127.0.0.1",
      GOATCITADEL_ROOT_DIR: root,
      GOATCITADEL_LOCAL_ENV_FILE: path.join(root, ".env"),
      GOATCITADEL_BACKUP_DIR: path.join(root, "backups"),
      GOATCITADEL_AUTH_MODE: "token",
      GOATCITADEL_AUTH_TOKEN: "allowance-restart-test-operator-token",
      GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "false",
      GOATCITADEL_DATABASE_DRIVER: "sqlite",
      GOATCITADEL_DISABLE_SECRET_STORE: "true",
      GOATCITADEL_RATE_LIMIT_ENABLED: "false",
      GOATCITADEL_DISABLE_MAINTENANCE_SCHEDULER: "true",
      GOATCITADEL_FEATURE_DURABLE_KERNEL_V1_ENABLED: "true",
    }))
      vi.stubEnv(key, value);
    await restartGateway();

    // Use different workspaces so the workspace grant cannot mask a leaked or missing thread grant.
    const { workspaceId } = await request<{ workspaceId: string }>("POST", "/api/v1/workspaces", 201, {
      name: "Thread allowance workspace",
    });
    const thread = await createChat(workspaceId, "Thread approval");
    const workspace = await createChat("default", "Workspace approval");
    const threadGrant = await approve(
      thread,
      await search(thread, "initial thread prompt", "waiting_for_approval"),
      "session",
    );
    const workspaceGrant = await approve(
      workspace,
      await search(workspace, "initial workspace prompt", "waiting_for_approval"),
      "workspace",
    );

    await restartGateway();
    for (const grant of [threadGrant, workspaceGrant]) expect((await readGrant(grant)).revokedAt).toBeUndefined();
    await search(thread, "original thread after restart", "completed");
    const sibling = await createChat(workspaceId, "Thread scope negative control");
    await search(sibling, "sibling thread still prompts after restart", "waiting_for_approval");
    const covered = await createChat(workspace.workspaceId, "New thread covered by workspace grant");
    await search(covered, "new thread after restart", "completed");

    const threadRevokedAt = await revoke(threadGrant);
    const workspaceRevokedAt = await revoke(workspaceGrant);
    await restartGateway();
    expect((await readGrant(threadGrant)).revokedAt).toBe(threadRevokedAt);
    expect((await readGrant(workspaceGrant)).revokedAt).toBe(workspaceRevokedAt);
    await search(thread, "original thread after revocation and restart", "waiting_for_approval");
    await search(covered, "previously covered thread after revocation and restart", "waiting_for_approval");
    const newThread = await createChat(workspace.workspaceId, "New thread after revocation");
    await search(newThread, "new workspace thread after revocation and restart", "waiting_for_approval");
  } finally {
    try {
      await gateway?.close();
    } finally {
      try {
        await provider?.close();
      } finally {
        vi.unstubAllEnvs();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }
}, 120_000);
