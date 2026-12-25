import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ChatLearnedFact,
  ChatLearnedFactsResponse,
  ChatLearnedSkill,
  ChatLearnedSkillsResponse,
  ChatThreadResponse,
  LearningReviewSource,
  RoutingPreflightResult,
} from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { BackgroundSkillDraftService } from "./services/background-skill-draft-service.js";
import { GatewayService } from "./services/gateway-service.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";

/**
 * Learned skills over the real Gateway, from ordinary Chat turns to the next prompt. The service tests build their
 * chats by hand; this proves that what a real turn stores passes the checks, and that the skill then reaches the model.
 * A fake OpenAI-compatible provider answers every turn; nothing leaves the machine.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TOKEN = "learned-skills-test-operator-1234567890";
const CORRECTION = "Release review: Always run the focused test suite before publishing changes.";

const ENV: Record<string, string> = {
  GATEWAY_HOST: "127.0.0.1",
  NODE_ENV: "test",
  GOATCITADEL_ALLOWED_ORIGINS: "http://localhost:5173",
  GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS: "false",
  // Learning binds an authenticated operator.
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
};

describe("learned skills over the real Gateway", { timeout: 300_000 }, () => {
  const originalEnv = new Map<string, string | undefined>();
  const prompts: string[] = [];
  let root = "";
  let app: FastifyInstance | undefined;
  let gateway: GatewayService | undefined;
  let provider: FakeOpenAiServer | undefined;
  let sequence = 0;
  const headers = () => ({ authorization: `Bearer ${TOKEN}`, "idempotency-key": `learned-skills-${++sequence}` });

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-learned-skills-"));
    provider = await startFakeOpenAiCompatibleServer((request) => {
      if (request.path === "/v1/models") return { body: { data: [{ id: "fake-chat", object: "model" }] } };
      if (request.path !== "/v1/chat/completions") return { status: 404 };
      const body = request.body as { messages: Array<{ content: unknown }>; stream?: boolean };
      prompts.push(body.messages.map((message) => JSON.stringify(message.content)).join(" "));
      const content = "The release is ready to publish.";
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

  /** One ordinary private chat with one finished turn. Returns its URL and what the model was sent. */
  async function chat(content: string, origin?: "system") {
    const { sessionId } = await call<{ sessionId: string }>("POST", "/api/v1/chat/sessions", {
      title: content,
      workspaceId: "default",
    });
    if (origin) await gateway!.storage.chatSessionMeta.patch(sessionId, { origin });
    const url = `/api/v1/chat/sessions/${sessionId}`;
    const { decision } = await call<RoutingPreflightResult>("POST", `${url}/route-preflight`, {
      action: "send",
      content,
      subagentPolicy: "off",
    });
    const from = prompts.length;
    await call("POST", `${url}/agent-send/stream`, {
      content,
      subagentPolicy: "off",
      providerId: decision.effectiveProviderId,
      model: decision.effectiveModel,
      routeDecision: decision,
    });
    const trace = (await call<ChatThreadResponse>("GET", `${url}/thread`)).turns.at(-1)!.trace;
    expect(trace.status).toBe("completed");
    return { url, turnId: trace.turnId, sent: prompts.slice(from).join(" ") };
  }

  it("switches on a correction made in three chats, offers it to the next chat, and takes it back on Undo", async () => {
    const learn = async () => {
      const source = await chat("Is the release ready to publish?");
      const result = await call<{ message: string; learning: { outcome: string; activation?: unknown } }>(
        "POST",
        `${source.url}/commands/parse`,
        { commandText: `/learn into candidate skill ${CORRECTION}` },
      );
      return { ...source, ...result };
    };
    await learn();
    expect((await learn()).learning.activation).toBeUndefined();
    const third = await learn();
    expect(third.learning, third.message).toMatchObject({
      outcome: "candidate_created",
      activation: { status: "switched_on" },
    });

    const read = async (): Promise<ChatLearnedSkill> => {
      const { items } = await call<ChatLearnedSkillsResponse>("GET", `${third.url}/learned-skills?workspaceId=default`);
      expect(items).toHaveLength(1);
      return items[0]!;
    };
    const learned = await read();
    expect(learned).toMatchObject({
      state: "switched_on_automatically",
      turnId: third.turnId,
      reason: expect.stringContaining("your corrections in 3 chats"),
    });
    expect(learned.instructions).toContain("focused test suite");

    // A fresh chat that does not mention it still sees it among the skills the model can draw on.
    const listed = "How the operator wants this done: Release review";
    expect((await chat("What is two plus two?")).sent).toContain(listed);

    // Naming it loads its instructions. A session that isn't the operator's own, such as another agent's, gets neither.
    const named = "Please do the Release review for this release.";
    const used = await chat(named);
    expect(used.sent).toContain("focused test suite");
    // A review of that turn may improve the skill; a turn that didn't use it offers nothing.
    const drafts = new BackgroundSkillDraftService({
      storage: gateway!.storage,
      rootDir: root,
      candidateRoot: gateway!.config.assistant.capabilities.candidateRoot,
    });
    const improvable = (sourceTurnId: string) =>
      drafts.readImprovableSkills({
        workspaceId: "default",
        sources: [{ sourceTurnId } as LearningReviewSource],
      });
    expect(await improvable(used.turnId)).toMatchObject([
      { candidateId: learned.candidateId, versionId: learned.versionId },
    ]);
    expect(await improvable(third.turnId)).toEqual([]);
    const elsewhere = (await chat(named, "system")).sent;
    expect(elsewhere).not.toContain(listed);
    expect(elsewhere).not.toContain("focused test suite");

    const change = async (action: "undo" | "switch-on") => {
      const { candidateId, versionId, revision } = await read();
      return await call("POST", `${third.url}/learned-skills/${candidateId}/${action}`, {
        workspaceId: "default",
        versionId,
        expectedRevision: revision,
      });
    };
    expect(await change("undo")).toEqual({ status: "done" });
    expect((await read()).state).toBe("undone");
    expect((await chat("What is three plus three?")).sent).not.toContain(listed);

    expect(await change("switch-on")).toEqual({ status: "done" });
    expect((await read()).state).toBe("switched_on");
    expect((await chat("What is four plus four?")).sent).toContain(listed);
  });

  it("saves a stated fact, uses it in the next chat, asks about a personal one, and takes it back on Undo", async () => {
    const facts = async (source: { url: string }) =>
      (await call<ChatLearnedFactsResponse>("GET", `${source.url}/learned-facts?workspaceId=default`)).items;
    const settled = async (source: { url: string }, state: ChatLearnedFact["state"]) =>
      await vi.waitFor(
        async () => {
          const [fact] = await facts(source);
          expect(fact?.state).toBe(state);
          return fact!;
        },
        { timeout: 60_000, interval: 250 },
      );
    const change = async (source: { url: string }, fact: ChatLearnedFact, action: string) =>
      await call("POST", `${source.url}/learned-facts/${fact.candidateId}/${action}`, {
        workspaceId: "default",
        revision: fact.revision,
      });

    const source = await chat("I prefer 24-hour times.");
    const saved = await settled(source, "saved");
    expect(saved.text).toBe("You prefer 24-hour times.");
    expect((await chat("Which 24-hour times do I prefer for the schedule?")).sent).toContain("I prefer 24-hour times.");

    const personal = await chat("Remember that I'm allergic to penicillin.");
    const asked = await settled(personal, "asks");
    expect(asked.reason).toBe("Health details are saved only when you say so.");
    await change(personal, asked, "dismiss");
    await settled(personal, "declined");

    await change(source, saved, "undo");
    await settled(source, "undone");
    expect((await chat("Which 24-hour times do I prefer for the plan?")).sent).not.toContain("I prefer 24-hour times.");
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
        label: "Learned skills test",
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
