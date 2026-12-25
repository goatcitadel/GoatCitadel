import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, ChatGoalRunResponse, ChatThreadResponse } from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { GatewayService } from "./services/gateway-service.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

/**
 * A goal over the real Gateway, policy engine and shell: the check command really runs, in the chat's folder, and only
 * because the operator started the goal. A fake OpenAI-compatible provider answers every turn; nothing leaves the machine.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TOKEN = "chat-goals-test-operator-1234567890";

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
  GOATCITADEL_FEATURE_SHELL_COMMANDS_IN_CHAT_ENABLED: "true",
};

describe("chat goals over the real Gateway", { timeout: 300_000 }, () => {
  const originalEnv = new Map<string, string | undefined>();
  const prompts: { role: string; text: string }[][] = [];
  let root = "";
  let app: FastifyInstance | undefined;
  let gateway: GatewayService | undefined;
  let provider: FakeOpenAiServer | undefined;
  let sequence = 0;
  const headers = () => ({ authorization: `Bearer ${TOKEN}`, "idempotency-key": `chat-goals-${++sequence}` });

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-chat-goals-"));
    provider = await startFakeOpenAiCompatibleServer((request) => {
      if (request.path === "/v1/models") return { body: { data: [{ id: "fake-chat", object: "model" }] } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as {
        messages: Array<{ role: string; content: unknown }>;
        stream?: boolean;
      };
      prompts.push(body.messages.map(({ role, content }) => ({ role, text: JSON.stringify(content) })));
      const content = "I worked on it.";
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
    fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
    writeConfig(path.join(root, "config"), provider.baseUrl);
    for (const [key, value] of Object.entries({ ...ENV, GOATCITADEL_ROOT_DIR: root })) {
      originalEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
    const caught = vi.spyOn(GatewayService.prototype, "initCritical");
    app = await buildApp();
    await app.ready();
    gateway = caught.mock.contexts[0] as GatewayService | undefined;
  }, 300_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await provider?.close();
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  });

  async function call<T>(method: "GET" | "POST", url: string, payload?: Record<string, unknown>): Promise<T> {
    const response = await app!.inject({ method, url, headers: headers(), ...(payload ? { payload } : {}) });
    expect(response.statusCode, response.body.slice(0, 2000)).toBeLessThan(300);
    return (response.headers["content-type"]?.toString().includes("json") ? response.json() : undefined) as T;
  }

  const newChat = async (title: string) => {
    const { sessionId } = await call<{ sessionId: string }>("POST", "/api/v1/chat/sessions", {
      title,
      workspaceId: "default",
    });
    return `/api/v1/chat/sessions/${sessionId}`;
  };
  const start = { goal: "Make the check pass" };

  const waitUntilStopped = (url: string) =>
    vi.waitFor(
      async () => {
        const { goalRun } = await call<ChatGoalRunResponse>("GET", `${url}/goal-runs`);
        expect(goalRun?.status, JSON.stringify(goalRun)).not.toBe("running");
        return goalRun!;
      },
      { timeout: 120_000, interval: 500 },
    );

  it("works until the check really passes, and shows each reply as an ordinary message", async () => {
    // Fails the first time it runs and passes the second.
    fs.writeFileSync(
      path.join(root, "workspace", "check.mjs"),
      `import fs from "node:fs";
if (fs.existsSync("ran-once")) { console.log("all good"); process.exit(0); }
fs.writeFileSync("ran-once", ""); console.log("1 failed"); process.exit(1);`,
    );
    const url = await newChat("Goal");
    const started = await call<ChatGoalRunResponse>("POST", `${url}/goal-runs`, {
      ...start,
      checkCommand: "node check.mjs",
    });
    expect(started).toMatchObject({ checksAvailable: true, goalRun: { status: "running" } });
    expect(started.goalRun).not.toHaveProperty("costLimitUsd");

    const finished = await waitUntilStopped(url);
    expect(finished, JSON.stringify(finished)).toMatchObject({
      status: "done",
      reason: "check_passed",
      lastCheck: { passed: true, exitCode: 0, output: "all good" },
    });

    const { turns } = await call<ChatThreadResponse>("GET", `${url}/thread`);
    expect(turns.map((turn) => turn.trace.status)).toEqual(["completed", "completed"]);
    expect(turns.at(-1)?.turnId).toBe(finished.lastTurnId);
    const second = prompts.find((prompt) => prompt.at(-1)?.text.includes("failed with exit code 1")) ?? [];
    expect(second.filter(({ text }) => text.includes("1 failed")).map(({ role }) => role)).toEqual(["system"]);
    // The output reaches the model, but is never saved as something the operator wrote.
    const written = turns.map((turn) => turn.userMessage.content);
    expect(written.at(-1)).toContain("failed with exit code 1");
    expect(written.join("\n")).not.toContain("1 failed");
    // Starting the goal was the approval for this command.
    expect((await call<{ items: ApprovalRequest[] }>("GET", "/api/v1/approvals?status=pending")).items).toEqual([]);
  });

  it("pauses a goal whose replies only talk, without any limit set", async () => {
    const url = await newChat("Only talk");
    await call("POST", `${url}/goal-runs`, start);
    const paused = await waitUntilStopped(url);
    expect(paused, JSON.stringify(paused)).toMatchObject({ status: "paused", reason: "no_progress" });
    const { turns } = await call<ChatThreadResponse>("GET", `${url}/thread`);
    expect(turns).toHaveLength(3);
  });

  it("refuses a command that always asks, and a chat that isn't the operator's own", async () => {
    const url = await newChat("Refused");
    const post = (payload: object) =>
      app!.inject({ method: "POST", url: `${url}/goal-runs`, headers: headers(), payload });
    const deletes = await post({ ...start, checkCommand: "rm -rf build" });
    expect(deletes.statusCode, deletes.body).toBe(400);
    await gateway!.storage.chatSessionMeta.patch(url.split("/").at(-1)!, { origin: "system" });
    const elsewhere = await post({ ...start, checkCommand: "node check.mjs" });
    expect(elsewhere.statusCode, elsewhere.body).toBe(409);
  });
});

/** Only the checked-in examples, plus the fake provider as the active model; never an operator's own config. */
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
  config.llm = {
    activeProviderId: "fake-openai",
    activeModel: "fake-chat",
    providers: [
      {
        providerId: "fake-openai",
        label: "Chat goals test",
        baseUrl: providerBaseUrl,
        apiStyle: "openai-chat-completions",
        defaultModel: "fake-chat",
      },
    ],
  };
  config.assistant.approvalExplainer.enabled = false;
  fs.writeFileSync(path.join(configDir, "goatcitadel.json"), JSON.stringify(config));
  fs.writeFileSync(
    path.join(configDir, "llm-model-metadata.json"),
    JSON.stringify({
      version: 1,
      entries: { "fake-openai/fake-chat": { contextWindow: 128_000, outputTokenLimit: 16_000 } },
    }),
  );
}
