import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ApprovalRequest, ChatThreadResponse } from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { startFakeOpenAiCompatibleServer } from "./test/fake-openai-server.js";

it.each(["approve", "reject"] as const)(
  "uses one approval for two Chat tools and honors %s",
  async (decision) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-chat-tool-batch-"));
    const workspace = path.join(root, "workspace");
    const file = path.join(workspace, "batch-fixture.txt");
    const planned = [
      { name: "fs_list", args: { path: workspace } },
      { name: "fs_stat", args: { path: file } },
    ];
    let observedToolResults = 0;
    let offeredTools: string[] = [];
    const provider = await startFakeOpenAiCompatibleServer(async (request) => {
      if (request.path === "/v1/models") return { body: { data: [{ id: "fixture-chat", object: "model" }] } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as {
        stream?: boolean;
        tools?: Array<{ function: { name: string } }>;
        messages?: Array<{ role: string; content: unknown }>;
      };
      const results = (body.messages ?? []).filter(({ role }) => role === "tool");
      if (body.stream && results.length > 0) observedToolResults = results.length;
      const names = body.tools?.map(({ function: tool }) => tool.name) ?? [];
      if (body.stream && names.length) offeredTools = names;
      const toolCalls =
        body.stream && !results.length && planned.every(({ name }) => names.includes(name))
          ? planned.map(({ name, args }, index) => ({
              index,
              id: `batch-call-${index}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            }))
          : undefined;
      const content = results.length ? "I received the two file checks." : "Fixture response without tool evidence.";
      return body.stream
        ? {
            sseFrames: [
              JSON.stringify({
                model: "fixture-chat",
                choices: [
                  {
                    index: 0,
                    delta: toolCalls ? { tool_calls: toolCalls } : { role: "assistant", content },
                    finish_reason: toolCalls ? "tool_calls" : "stop",
                  },
                ],
              }),
              "[DONE]",
            ],
          }
        : {
            body: {
              model: "fixture-chat",
              choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            },
          };
    });
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    const abort = new AbortController();
    try {
      const configDir = path.join(root, "config");
      await fs.mkdir(configDir);
      await fs.mkdir(workspace);
      await fs.writeFile(file, "Combined approval fixture.");
      const config = JSON.parse(
        await fs.readFile(new URL("../../../config/goatcitadel.example.json", import.meta.url), "utf8"),
      );
      config.llm = {
        activeProviderId: "fixture-openai",
        activeModel: "fixture-chat",
        providers: [
          {
            providerId: "fixture-openai",
            label: "Tool batch fixture",
            baseUrl: provider.baseUrl,
            apiStyle: "openai-chat-completions",
            defaultModel: "fixture-chat",
          },
        ],
      };
      config.assistant.approvalExplainer.enabled = false;
      config.toolPolicy.tools = {
        ...config.toolPolicy.tools,
        approvalMode: "approve_all",
        allow: ["fs.list", "fs.stat"],
      };
      config.toolPolicy.sandbox.writeJailRoots = [workspace];
      await fs.writeFile(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
      await fs.writeFile(path.join(configDir, "tool-policy.json"), JSON.stringify(config.toolPolicy));
      await fs.writeFile(
        path.join(configDir, "llm-model-metadata.json"),
        JSON.stringify({
          version: 1,
          entries: { "fixture-openai/fixture-chat": { contextWindow: 64_000, outputTokenLimit: 4096 } },
        }),
      );
      const token = "combined-chat-approval-fixture-token";
      for (const [key, value] of Object.entries({
        GATEWAY_HOST: "127.0.0.1",
        NODE_ENV: "test",
        GOATCITADEL_ROOT_DIR: root,
        GOATCITADEL_AUTH_MODE: "token",
        GOATCITADEL_AUTH_TOKEN: token,
        GOATCITADEL_AUTH_ALLOW_LOOPBACK_BYPASS: "false",
        GOATCITADEL_DATABASE_DRIVER: "sqlite",
        GOATCITADEL_RATE_LIMIT_ENABLED: "false",
        GOATCITADEL_DISABLE_MAINTENANCE_SCHEDULER: "true",
        GOATCITADEL_FEATURE_DURABLE_KERNEL_V1_ENABLED: "true",
      }))
        vi.stubEnv(key, value);
      let sequence = 0;
      const headers = () => ({ authorization: `Bearer ${token}`, "idempotency-key": `batch-${++sequence}` });
      app = await buildApp();
      const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
      const session = await app.inject({
        method: "POST",
        url: "/api/v1/chat/sessions",
        headers: headers(),
        payload: { title: "Combined approval fixture" },
      });
      expect(session.statusCode, session.body).toBe(201);
      const url = `/api/v1/chat/sessions/${session.json().sessionId}`;
      const input = {
        content: "Use fs.list and fs.stat for the two independent checks in the fixture plan.",
        providerId: "fixture-openai",
        model: "fixture-chat",
        subagentPolicy: "off",
        webMode: "off",
        memoryMode: "off",
        useMemory: false,
      };
      const preflight = await app.inject({
        method: "POST",
        url: `${url}/route-preflight`,
        headers: headers(),
        payload: { action: "send", ...input },
      });
      expect(preflight.statusCode, preflight.body).toBe(200);
      const sent = await fetch(`${baseUrl}${url}/agent-send/stream`, {
        method: "POST",
        headers: { ...headers(), "content-type": "application/json" },
        body: JSON.stringify({ ...input, routeDecision: preflight.json().decision }),
        signal: abort.signal,
      });
      expect(sent.status).toBe(200);
      const drained = sent.text();
      void drained.catch(() => undefined);
      const readTurn = async () => {
        const response = await app!.inject({ method: "GET", url: `${url}/thread`, headers: headers() });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<ChatThreadResponse>().turns.at(-1);
      };
      const waiting = await vi.waitFor(
        async () => {
          const turn = await readTurn();
          expect(turn?.trace.status, JSON.stringify({ trace: turn?.trace, offeredTools })).toBe("waiting_for_approval");
          return turn!;
        },
        { timeout: 35_000 },
      );
      expect(waiting.toolRuns).toHaveLength(1);
      expect(waiting.toolRuns[0]).toMatchObject({ toolName: "chat.tool_batch", status: "approval_required" });
      const approvalId = waiting.toolRuns[0]!.approvalId!;
      const approvalsUrl = `/api/v1/approvals/${approvalId}`;
      const approvalList = await app.inject({
        method: "GET",
        url: "/api/v1/approvals?status=pending",
        headers: headers(),
      });
      expect(approvalList.json().items.map((item: ApprovalRequest) => item.approvalId)).toEqual([approvalId]);
      const review = await app.inject({ method: "GET", url: approvalsUrl, headers: headers() });
      expect(review.json().preview.reviewedSteps).toMatchObject([{ title: "List files" }, { title: "Inspect a file" }]);
      const resolved = await app.inject({
        method: "POST",
        url: decision === "approve" ? "/api/v1/chat/tools/approve" : `${approvalsUrl}/resolve`,
        headers: headers(),
        payload:
          decision === "approve"
            ? { sessionId: waiting.trace.sessionId, approvalId, allowScope: "session" }
            : { decision },
      });
      expect(resolved.statusCode, resolved.body).toBe(200);
      if (decision === "approve") expect(resolved.json()).toMatchObject({ allowScope: "once" });
      await vi.waitFor(
        async () => {
          const turn = await readTurn();
          expect(turn?.turnId).toBe(waiting.turnId);
          if (decision === "approve") {
            expect(turn?.toolRuns[0]?.result, JSON.stringify(turn?.trace)).toMatchObject({
              complete: true,
              steps: [
                { toolName: "fs.list", outcome: "executed" },
                { toolName: "fs.stat", outcome: "executed" },
              ],
            });
            expect(observedToolResults).toBe(2);
            expect(turn?.trace.status).toBe("completed");
          } else {
            expect(turn?.toolRuns[0]?.status).toBe("blocked");
            expect(observedToolResults).toBe(0);
          }
        },
        { timeout: 35_000 },
      );
      const remaining = await app.inject({
        method: "GET",
        url: "/api/v1/approvals?status=pending",
        headers: headers(),
      });
      expect(remaining.json().items).toEqual([]);
    } finally {
      abort.abort();
      await app?.close();
      await provider.close();
      vi.unstubAllEnvs();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
