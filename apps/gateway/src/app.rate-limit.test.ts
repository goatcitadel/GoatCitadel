import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";

const TOKEN = "security-review-token-1234567890";
// Full Fastify app boots are import-heavy; under a loaded machine (verify lanes
// building concurrently) 45s was routinely exceeded. Generous by design — a real
// hang still fails, just later.
const RATE_LIMIT_TEST_TIMEOUT_MS = 120_000;
const ENV_KEYS = [
  "GATEWAY_HOST",
  "GOATCITADEL_ALLOWED_ORIGINS",
  "GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS",
  "GOATCITADEL_AUTH_MODE",
  "GOATCITADEL_AUTH_TOKEN",
  "GOATCITADEL_RATE_LIMIT_ENABLED",
  "GOATCITADEL_RATE_LIMIT_MAX_GENERAL",
  "GOATCITADEL_RATE_LIMIT_MAX_MUTATION",
  "GOATCITADEL_RATE_LIMIT_MAX_AUTH",
  "GOATCITADEL_RATE_LIMIT_MAX_SSE_CONNECT",
  "GOATCITADEL_RATE_LIMIT_MAX_WEBHOOK_INGRESS",
  "GOATCITADEL_RATE_LIMIT_MAX_WEBHOOK_ACCEPTED",
  "GOATCITADEL_DATABASE_DRIVER",
  "GOATCITADEL_ROOT_DIR",
  "GOATCITADEL_RATE_LIMIT_FIXTURE_KEY",
] as const;

const originalEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
const tempRoots: string[] = [];
const unexpectedFetch = vi.fn<typeof fetch>(async () => {
  throw new Error("Rate-limit fixtures must not contact external services.");
});

describe("gateway route rate limits", () => {
  beforeEach(() => {
    unexpectedFetch.mockClear();
    vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
      // Startup inspects optional local inference even when it is disabled.
      // Keep that check deterministic without contacting a running local server.
      if (args[0] === "http://127.0.0.1:8080/health" && args[1]?.method === "GET") {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return unexpectedFetch(...args);
    });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      const original = originalEnv.get(key);
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
    for (const root of tempRoots.splice(0)) {
      await removeTempRoot(root);
    }
    expect(unexpectedFetch).not.toHaveBeenCalled();
  });

  it(
    "applies mutation rate limits to security-sensitive control-plane routes",
    async () => {
      configureRateLimitedGateway();
      const app = await buildApp();
      try {
        await expectMutationRouteToRateLimit(
          app,
          "/api/v1/llm/providers/openai-codex/oauth/device/start",
          "203.0.113.41",
        );
        await expectMutationRouteToRateLimit(app, "/api/v1/approvals", "203.0.113.42");
      } finally {
        await app.close();
      }
    },
    RATE_LIMIT_TEST_TIMEOUT_MS,
  );

  it(
    "applies explicit rate limits to Slack OAuth routes",
    async () => {
      configureRateLimitedGateway();
      const app = await buildApp();
      try {
        await expectRouteToRateLimit(app, "GET", "/api/v1/integrations/slack/oauth/status", "203.0.113.51", 200);
        await expectRouteToRateLimit(app, "POST", "/api/v1/integrations/slack/oauth/start", "203.0.113.52", 400);
        await expectRouteToRateLimit(app, "GET", "/api/v1/integrations/slack/oauth/callback", "203.0.113.53", 400);
        await expectRouteToRateLimit(app, "POST", "/api/v1/integrations/slack/oauth/disconnect", "203.0.113.54", 400);
      } finally {
        await app.close();
      }
    },
    RATE_LIMIT_TEST_TIMEOUT_MS,
  );

  it(
    "applies explicit rate limits to provider webhook routes",
    async () => {
      configureRateLimitedGateway();
      const app = await buildApp();
      try {
        await expectRouteToRateLimit(
          app,
          "POST",
          "/api/v1/integrations/connections/11111111-1111-1111-1111-111111111111/slack/webhook",
          "203.0.113.61",
          404,
        );
        await expectRouteToRateLimit(
          app,
          "POST",
          "/api/v1/integrations/connections/11111111-1111-1111-1111-111111111111/telegram/webhook",
          "203.0.113.62",
          404,
        );
        await expectRouteToRateLimit(
          app,
          "GET",
          "/api/v1/integrations/connections/11111111-1111-1111-1111-111111111111/whatsapp/webhook",
          "203.0.113.63",
          404,
        );
        await expectRouteToRateLimit(
          app,
          "POST",
          "/api/v1/integrations/connections/11111111-1111-1111-1111-111111111111/whatsapp/webhook",
          "203.0.113.64",
          404,
        );
        await expectRouteToRateLimit(
          app,
          "POST",
          "/api/v1/integrations/connections/11111111-1111-1111-1111-111111111111/line/webhook",
          "203.0.113.65",
          404,
        );
        await expectRouteToRateLimit(
          app,
          "POST",
          "/api/v1/integrations/connections/11111111-1111-1111-1111-111111111111/nextcloud-talk/webhook",
          "203.0.113.66",
          404,
        );
        // The composed trigger endpoint owns its signature boundary and shares a
        // coarse ingress bucket across trigger IDs, including unknown IDs.
        expect(app.routeAccessManifest.find((entry) => entry.url === "/api/v1/triggers/:triggerId/fire")).toMatchObject(
          { method: "POST", accessClass: "webhook", classificationSource: "explicit" },
        );
        for (const [attempt, expected] of [401, 401, 429].entries()) {
          const response = await app.inject({
            method: "POST",
            url: "/api/v1/triggers/unknown-" + attempt + "/fire",
            remoteAddress: "203.0.113.67",
            headers: { "x-goatcitadel-event-id": "fixture-event" },
            payload: {},
          });
          expect(response.statusCode).toBe(expected);
          if (expected === 401) expect(response.json()).toEqual({ error: "Invalid webhook authentication" });
        }
      } finally {
        await app.close();
      }
    },
    RATE_LIMIT_TEST_TIMEOUT_MS,
  );

  it(
    "keeps secure Chat configuration bounded and no-store when general rate limiting is disabled",
    async () => {
      configureRateLimitedGateway(false);
      const app = await buildApp();
      try {
        const statuses: number[] = [];
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const response = await app.inject({
            method: "POST",
            url: `/api/v1/chat/sessions/missing-${attempt}/turns/missing-${attempt}/user-input/secure-prompt-${attempt}/secure-configuration`,
            remoteAddress: "127.0.0.1",
            headers: {
              authorization: `Bearer ${TOKEN}`,
              "idempotency-key": `secure-rate-limit-${attempt}`,
            },
            // Rate limiting happens before strict body validation. Keeping the
            // request invalid proves the mandatory bucket without entering the
            // runtime configuration owner or carrying a credential-like value.
            payload: { secret: "" },
          });
          statuses.push(response.statusCode);
          expect(response.headers["cache-control"]).toBe("no-store");
          expect(response.headers.pragma).toBe("no-cache");
        }
        expect(statuses.slice(0, 5)).not.toContain(429);
        expect(statuses[5]).toBe(429);
      } finally {
        await app.close();
      }
    },
    RATE_LIMIT_TEST_TIMEOUT_MS,
  );
});

function configureRateLimitedGateway(enabled = true): void {
  delete process.env.GOATCITADEL_RATE_LIMIT_FIXTURE_KEY;
  process.env.GATEWAY_HOST = "127.0.0.1";
  process.env.GOATCITADEL_ALLOWED_ORIGINS = "http://localhost:5173";
  process.env.GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS = "false";
  process.env.GOATCITADEL_AUTH_MODE = "token";
  process.env.GOATCITADEL_AUTH_TOKEN = TOKEN;
  process.env.GOATCITADEL_RATE_LIMIT_ENABLED = String(enabled);
  process.env.GOATCITADEL_RATE_LIMIT_MAX_GENERAL = "2";
  process.env.GOATCITADEL_RATE_LIMIT_MAX_MUTATION = "2";
  process.env.GOATCITADEL_RATE_LIMIT_MAX_AUTH = "20";
  process.env.GOATCITADEL_RATE_LIMIT_MAX_SSE_CONNECT = "20";
  process.env.GOATCITADEL_RATE_LIMIT_MAX_WEBHOOK_INGRESS = "2";
  process.env.GOATCITADEL_RATE_LIMIT_MAX_WEBHOOK_ACCEPTED = "1";
  process.env.GOATCITADEL_DATABASE_DRIVER = "sqlite";
  process.env.GOATCITADEL_ROOT_DIR = createIsolatedConfigRoot();
}

function createIsolatedConfigRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-rate-limit-"));
  tempRoots.push(root);
  const config = path.join(root, "config");
  fs.mkdirSync(config);
  // Explicit fixture inputs prevent local provider credentials, schedules and
  // absolute data paths from leaking into these application-level tests.
  const files: Record<string, unknown> = {
    "assistant.config.json": { auth: { mode: "none" } },
    "tool-policy.json": {
      profiles: {},
      tools: { profile: "minimal", allow: [], deny: [] },
      agents: {},
      sandbox: { writeJailRoots: [], readOnlyRoots: [] },
    },
    "budgets.json": {
      mode: "balanced",
      daily: { tokensWarning: 1000, tokensHardCap: 2000, usdWarning: 1, usdHardCap: 2 },
      session: { tokensHardCap: 1000, turnMaxInputTokens: 500, turnMaxOutputTokens: 500 },
    },
    "llm-providers.json": {
      activeProviderId: "fixture",
      providers: [
        {
          providerId: "fixture",
          label: "Unconfigured test provider",
          baseUrl: "https://provider.invalid/v1",
          apiStyle: "openai-chat-completions",
          defaultModel: "fixture",
          apiKeyEnv: "GOATCITADEL_RATE_LIMIT_FIXTURE_KEY",
        },
      ],
    },
    "cron-jobs.json": { jobs: [] },
  };
  for (const [name, value] of Object.entries(files))
    fs.writeFileSync(path.join(config, name), `${JSON.stringify(value)}\n`, "utf8");
  return root;
}

async function removeTempRoot(root: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.promises.rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isRetriableWindowsCleanupError(error) || attempt === 4) {
        throw error;
      }
      await delay(100 * (attempt + 1));
    }
  }
}

function isRetriableWindowsCleanupError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code !== undefined &&
    ["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(String((error as NodeJS.ErrnoException).code))
  );
}

async function expectMutationRouteToRateLimit(app: Awaited<ReturnType<typeof buildApp>>, url: string, ip: string) {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await app.inject({
      method: "POST",
      url,
      remoteAddress: ip,
      headers: {
        authorization: `Bearer ${TOKEN}`,
      },
    });
    statuses.push(response.statusCode);
  }

  expect(statuses).toEqual([400, 400, 429]);
}

async function expectRouteToRateLimit(
  app: Awaited<ReturnType<typeof buildApp>>,
  method: "GET" | "POST",
  url: string,
  ip: string,
  expectedInitialStatus: number,
) {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await app.inject({
      method,
      url,
      remoteAddress: ip,
      headers: {
        authorization: `Bearer ${TOKEN}`,
      },
      ...(method === "POST" ? { payload: {} } : {}),
    });
    statuses.push(response.statusCode);
  }

  expect(statuses).toEqual([expectedInitialStatus, expectedInitialStatus, 429]);
}
