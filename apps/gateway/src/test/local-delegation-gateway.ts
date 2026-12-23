import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import type {
  ChatSubagentPolicy,
  ChatThreadResponse,
  DurableRunRecord,
  RoutingPreflightResult,
} from "@goatcitadel/contracts";
import type { buildApp } from "../app.js";
import type { FakeOpenAiRequest, FakeOpenAiResponse } from "./fake-openai-server.js";

const TOKEN = "local-delegation-test-1234567890";
const ENV_KEYS = [
  "GATEWAY_HOST",
  "NODE_ENV",
  "GOATCITADEL_ALLOWED_ORIGINS",
  "GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS",
  "GOATCITADEL_AUTH_MODE",
  "GOATCITADEL_AUTH_TOKEN",
  "GOATCITADEL_DATABASE_DRIVER",
  "GOATCITADEL_DEV_DIAGNOSTICS_ENABLED",
  "GOATCITADEL_RATE_LIMIT_ENABLED",
  "GOATCITADEL_ROOT_DIR",
] as const;
const originalEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
const tempRoots: string[] = [];

/** Undoes `configureGateway`: puts the environment back and deletes the temporary roots. */
export async function restoreGatewayEnvironment(): Promise<void> {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of tempRoots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
}

export function successfulStreamResponse(request: FakeOpenAiRequest, content: string): FakeOpenAiResponse {
  const body = (request.body ?? {}) as Record<string, unknown>;
  if (body.stream !== true) {
    return {
      body: {
        id: "local-delegation-completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        model: typeof body.model === "string" ? body.model : "fake-chat",
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      },
    };
  }
  return {
    sseFrames: [
      JSON.stringify({
        id: "local-delegation-stream",
        choices: [{ index: 0, delta: { content }, finish_reason: "stop" }],
        model: typeof body.model === "string" ? body.model : "fake-chat",
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      }),
      "[DONE]",
    ],
  };
}

export async function routePreflight(
  app: Awaited<ReturnType<typeof buildApp>>,
  sessionId: string,
  content: string,
  idempotencyKey: string,
  subagentPolicy: ChatSubagentPolicy | undefined = "off",
): Promise<RoutingPreflightResult> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/route-preflight`,
    headers: mutationHeaders(idempotencyKey),
    payload: { action: "send", content, subagentPolicy },
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json() as RoutingPreflightResult;
  expect(result.blockedReason).toBeUndefined();
  return result;
}

export function sendPayload(
  content: string,
  preflight: RoutingPreflightResult,
  subagentPolicy: ChatSubagentPolicy | undefined = "off",
): Record<string, unknown> {
  return {
    content,
    providerId: preflight.decision.effectiveProviderId,
    model: preflight.decision.effectiveModel,
    subagentPolicy,
    routeDecision: preflight.decision,
  };
}

export async function readThread(
  app: Awaited<ReturnType<typeof buildApp>>,
  sessionId: string,
): Promise<ChatThreadResponse> {
  const response = await app.inject({
    method: "GET",
    url: `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/thread`,
    headers: operatorHeaders(),
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as ChatThreadResponse;
}

export async function readDurableRun(
  app: Awaited<ReturnType<typeof buildApp>>,
  runId: string,
): Promise<DurableRunRecord> {
  const response = await app.inject({
    method: "GET",
    url: `/api/v1/durable/runs/${encodeURIComponent(runId)}`,
    headers: operatorHeaders(),
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as DurableRunRecord;
}

export async function pollFor<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last).slice(0, 4_000)}`);
}

export function operatorHeaders(): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}` };
}

export function mutationHeaders(idempotencyKey: string): Record<string, string> {
  return { ...operatorHeaders(), "idempotency-key": idempotencyKey };
}

export function createDeferred<T>(): { promise: Promise<T>; resolve: (value?: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve: (value?: T) => resolve(value as T) };
}

export function configureGateway(providerBaseUrl: string): void {
  process.env.GATEWAY_HOST = "127.0.0.1";
  process.env.NODE_ENV = "test";
  process.env.GOATCITADEL_ALLOWED_ORIGINS = "http://localhost:5173";
  process.env.GOATCITADEL_ALLOW_TAILNET_DEV_ORIGINS = "false";
  process.env.GOATCITADEL_AUTH_MODE = "token";
  process.env.GOATCITADEL_AUTH_TOKEN = TOKEN;
  process.env.GOATCITADEL_DATABASE_DRIVER = "sqlite";
  process.env.GOATCITADEL_DEV_DIAGNOSTICS_ENABLED = "true";
  process.env.GOATCITADEL_RATE_LIMIT_ENABLED = "false";
  process.env.GOATCITADEL_ROOT_DIR = createIsolatedConfigRoot(providerBaseUrl);
}

function createIsolatedConfigRoot(providerBaseUrl: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-local-delegation-"));
  const repoRoot = findRepoRoot();
  fs.cpSync(path.join(repoRoot, "config"), path.join(root, "config"), { recursive: true });
  const llmConfig = {
    activeProviderId: "fake-openai",
    activeModel: "fake-chat",
    providers: [
      {
        providerId: "fake-openai",
        label: "Fake OpenAI",
        baseUrl: providerBaseUrl,
        apiStyle: "openai-chat-completions",
        defaultModel: "fake-chat",
      },
    ],
  };
  const unifiedConfigPath = path.join(root, "config", "goatcitadel.json");
  const baseConfigPath = path.join(root, "config", "goatcitadel.example.json");
  const unifiedConfig = JSON.parse(fs.readFileSync(baseConfigPath, "utf8")) as Record<string, unknown>;
  unifiedConfig.llm = llmConfig;
  fs.writeFileSync(unifiedConfigPath, `${JSON.stringify(unifiedConfig, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(root, "config", "llm-providers.json"), `${JSON.stringify(llmConfig, null, 2)}\n`, "utf8");
  const metadataPath = path.join(root, "config", "llm-model-metadata.json");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as { entries: Record<string, unknown> };
  metadata.entries["fake-openai/fake-chat"] = {
    contextWindow: 128_000,
    outputTokenLimit: 16_000,
    reasoning: { supportedEfforts: ["low", "medium", "high"] },
  };
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  tempRoots.push(root);
  return root;
}

function findRepoRoot(): string {
  let current = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(current, "config", "goatcitadel.example.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) throw new Error("Unable to locate GoatCitadel repository root.");
    current = parent;
  }
}
