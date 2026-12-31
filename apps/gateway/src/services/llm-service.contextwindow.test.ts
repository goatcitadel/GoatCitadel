import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LlmConfigFile, LlmModelMetadataEntry, LlmModelRecord } from "@goatcitadel/contracts";
import { LlmService } from "./llm-service.js";
import { SecretStoreService } from "./secret-store-service.js";

function createNoopSecretStore(): SecretStoreService {
  return {
    isAvailable: () => false,
    setProviderApiKey: () => undefined,
    getProviderApiKey: () => undefined,
    deleteProviderApiKey: () => undefined,
    setSecret: () => undefined,
    getSecret: () => undefined,
    deleteSecret: () => undefined,
    status: (providerId: string) => ({ providerId, hasSecret: false, source: "none" }),
  } as unknown as SecretStoreService;
}

function writeManifest(dir: string, entries: Record<string, LlmModelMetadataEntry>): string {
  const path = join(dir, "manifest.json");
  writeFileSync(path, JSON.stringify({ version: 1, entries }));
  return path;
}

function buildAnthropicConfig(): LlmConfigFile {
  return {
    activeProviderId: "anthropic",
    activeModel: "claude-opus-4-7",
    providers: [
      {
        providerId: "anthropic",
        label: "Anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiStyle: "anthropic-messages",
        defaultModel: "claude-opus-4-7",
      },
    ],
  };
}

describe("LlmService model metadata decoration", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "llm-svc-meta-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("listModels decorates records with manifest contextWindow/outputTokenLimit", async () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const models = await service.listModels("anthropic");
    const opus = models.find((m) => m.id === "claude-opus-4-7");
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.outputTokenLimit).toBe(32_000);
  });

  it("listModels preserves pre-existing record fields over manifest defaults", async () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const preExisting: LlmModelRecord = {
      id: "claude-opus-4-7",
      contextWindow: 500_000,
      outputTokenLimit: 16_000,
    };
    const enriched = (
      service as unknown as {
        enrichModelRecord(providerId: string, record: LlmModelRecord): LlmModelRecord;
      }
    ).enrichModelRecord("anthropic", preExisting);
    expect(enriched.contextWindow).toBe(500_000);
    expect(enriched.outputTokenLimit).toBe(16_000);
  });

  it("listModelsWithSource decorates items returned in the discovery result", async () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const result = await service.listModelsWithSource("anthropic");
    const opus = result.items.find((m) => m.id === "claude-opus-4-7");
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.outputTokenLimit).toBe(32_000);
  });

  it("previewModels decorates items returned in the fallback branch", async () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const preview = await service.previewModels({
      providerId: "anthropic",
      baseUrl: "http://127.0.0.1:1/v1",
      apiStyle: "anthropic-messages",
    });
    const opus = preview.items.find((m) => m.id === "claude-opus-4-7");
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.outputTokenLimit).toBe(32_000);
  });

  it("clampActiveModelSummaryReserve clamps requested tokens to the active model's outputTokenLimit", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const result = service.clampActiveModelSummaryReserve(200_000);
    expect(result.value).toBe(32_000);
    expect(result.clamped).toBe(true);
    expect(result.warning).toBeDefined();
  });

  it("clampActiveModelSummaryReserve passes through when active model has no manifest entry", () => {
    const manifestPath = writeManifest(tmp, {
      "openai/gpt-5.4": { contextWindow: 400_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const result = service.clampActiveModelSummaryReserve(200_000);
    expect(result.value).toBe(200_000);
    expect(result.clamped).toBe(false);
    expect(result.warning).toBeUndefined();
  });

  it("getRuntimeConfig surfaces active model contextWindow/outputTokenLimit at top level", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const config = service.getRuntimeConfig();
    expect(config.activeModelContextWindow).toBe(1_000_000);
    expect(config.activeModelOutputTokenLimit).toBe(32_000);
  });

  it("getModelContextWindow resolves only the exact server-owned route metadata", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
      "openai/gpt-5.4": { contextWindow: 400_000, outputTokenLimit: 16_000 },
    });
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    expect(service.getModelContextWindow("openai", "gpt-5.4")).toBe(400_000);
    expect(service.getModelContextWindow("openai", "gpt-missing")).toBeUndefined();
    expect(service.getModelContextWindow("missing", "claude-opus-4-7")).toBeUndefined();
  });

  it("uses local compaction only for a known model window on the selected loopback endpoint", () => {
    const limits = { contextWindow: 65_536, outputTokenLimit: 16_384 };
    const modelMetadataPath = writeManifest(tmp, {
      "custom/chat": limits,
      "custom/invalid": { ...limits, localCompactionPercent: 101 },
      "llamacpp/chat": { ...limits, localCompactionPercent: 70 },
      "studio/*": { ...limits, localCompactionPercent: 65 },
      "studio/chat": { ...limits, localCompactionPercent: 90 },
    });
    const config = buildAnthropicConfig();
    for (const [providerId, baseUrl] of Object.entries({
      custom: "http://127.0.0.1:8080/v1",
      llamacpp: "https://hosted.example/v1",
      studio: "https://[::1]:1234/v1",
    })) {
      config.providers.push({
        providerId,
        label: providerId,
        baseUrl,
        apiStyle: "openai-chat-completions",
        defaultModel: "chat",
      });
    }
    const service = new LlmService(config, process.env, { secretStore: createNoopSecretStore(), modelMetadataPath });
    expect(service.isLocalProvider("custom")).toBe(true);
    expect(service.isLocalProvider("studio")).toBe(true);
    expect(service.isLocalProvider("llamacpp")).toBe(false);
    expect(service.isLocalProvider("missing")).toBe(false);
    expect(service.getLocalChatCompaction("custom", "chat")).toEqual({ ...limits, percent: 80 });
    expect(service.getLocalChatCompaction("custom", "invalid")).toEqual({ ...limits, percent: 80 });
    expect(service.getLocalChatCompaction("studio", "chat")).toEqual({ ...limits, percent: 90 });
    expect(service.getLocalChatCompaction("studio", "other")).toEqual({ ...limits, percent: 65 });
    expect(service.getLocalChatCompaction("studio", "")).toBeUndefined();
    expect(service.getLocalChatCompaction("custom", "unknown")).toBeUndefined();
    expect(service.getLocalChatCompaction("llamacpp", "chat")).toBeUndefined();
  });

  it("fingerprints canonical secret-free endpoint, auth-shape, header-name, proxy, TLS, and model route selectors", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const buildService = (overrides: Partial<LlmConfigFile["providers"][number]> = {}) =>
      new LlmService(
        {
          activeProviderId: "anthropic",
          activeModel: "claude-opus-4-7",
          providers: [
            {
              providerId: "anthropic",
              label: "Anthropic",
              baseUrl: "https://api.anthropic.com/v1",
              apiStyle: "anthropic-messages",
              defaultModel: "claude-opus-4-7",
              apiKeyEnv: "ANTHROPIC_TOKEN",
              request: {
                headers: { "X-Tenant": "tenant-secret-a", "X-Trace": "trace-secret-a" },
                auth: {
                  type: "bearer",
                  headerName: "X-Provider-Auth",
                  token: "raw-provider-secret-a",
                  tokenEnv: "ANTHROPIC_TOKEN",
                },
                proxy: {
                  url: "https://proxy.example.test/route?token=raw-query-secret-a",
                  bypassHosts: ["B.example.test", "a.example.test"],
                  auth: {
                    type: "header",
                    headerName: "X-Proxy-Auth",
                    value: "raw-proxy-secret-a",
                    valueEnv: "PROXY_TOKEN",
                  },
                  tls: { clientCertPath: "proxy-cert.pem", clientKeyPath: "proxy-key.pem" },
                },
                tls: { caCertPath: "provider-ca.pem", serverName: "API.ANTHROPIC.COM" },
              },
              ...overrides,
            },
          ],
        },
        process.env,
        { secretStore: createNoopSecretStore(), modelMetadataPath: manifestPath },
      );
    const first = buildService().getProviderRouteConfigFingerprint("anthropic", "claude-opus-4-7");
    const reorderedWithRotatedRawSecrets = buildService({
      request: {
        headers: { "X-Trace": "trace-secret-b", "X-Tenant": "tenant-secret-b" },
        auth: {
          type: "bearer",
          headerName: "x-provider-auth",
          token: "raw-provider-secret-b",
          tokenEnv: "ANTHROPIC_TOKEN",
        },
        proxy: {
          url: "https://proxy.example.test/route?token=raw-query-secret-b",
          bypassHosts: ["a.example.test", "b.example.test"],
          auth: {
            type: "header",
            headerName: "x-proxy-auth",
            value: "raw-proxy-secret-b",
            valueEnv: "PROXY_TOKEN",
          },
          tls: { clientKeyPath: "proxy-key.pem", clientCertPath: "proxy-cert.pem" },
        },
        tls: { serverName: "api.anthropic.com", caCertPath: "provider-ca.pem" },
      },
    }).getProviderRouteConfigFingerprint("anthropic", "claude-opus-4-7");
    const changedAuthShape = buildService({
      apiKeyEnv: "ANTHROPIC_TOKEN_V2",
    }).getProviderRouteConfigFingerprint("anthropic", "claude-opus-4-7");
    const changedEndpoint = buildService({
      baseUrl: "https://regional.anthropic.example/v1",
    }).getProviderRouteConfigFingerprint("anthropic", "claude-opus-4-7");

    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(reorderedWithRotatedRawSecrets).toBe(first);
    expect(changedAuthShape).not.toBe(first);
    expect(changedEndpoint).not.toBe(first);
  });

  it("getRuntimeConfig surfaces per-provider metadata for each provider's defaultModel", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
      "openai/gpt-5.4": { contextWindow: 400_000, outputTokenLimit: 16_000 },
    });
    const config: LlmConfigFile = {
      activeProviderId: "anthropic",
      activeModel: "claude-opus-4-7",
      providers: [
        {
          providerId: "anthropic",
          label: "Anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          apiStyle: "anthropic-messages",
          defaultModel: "claude-opus-4-7",
        },
        {
          providerId: "openai",
          label: "OpenAI",
          baseUrl: "https://api.openai.com/v1",
          apiStyle: "openai-chat-completions",
          defaultModel: "gpt-5.4",
        },
      ],
    };
    const service = new LlmService(config, process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const runtime = service.getRuntimeConfig();
    const anthropic = runtime.providers.find((p) => p.providerId === "anthropic");
    const openai = runtime.providers.find((p) => p.providerId === "openai");
    expect(anthropic?.activeModelContextWindow).toBe(1_000_000);
    expect(anthropic?.activeModelOutputTokenLimit).toBe(32_000);
    expect(openai?.activeModelContextWindow).toBe(400_000);
    expect(openai?.activeModelOutputTokenLimit).toBe(16_000);
  });

  it("getRuntimeConfig handles missing manifest entries gracefully", () => {
    const manifestPath = writeManifest(tmp, {});
    const service = new LlmService(buildAnthropicConfig(), process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const config = service.getRuntimeConfig();
    expect(config.activeModelContextWindow).toBeUndefined();
    expect(config.activeModelOutputTokenLimit).toBeUndefined();
    const provider = config.providers.find((p) => p.providerId === "anthropic");
    expect(provider?.activeModelContextWindow).toBeUndefined();
    expect(provider?.activeModelOutputTokenLimit).toBeUndefined();
  });

  it("getRuntimeConfig per-provider metadata tracks activeModel for the active provider when it differs from defaultModel", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-sonnet-4-6": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 64_000 },
    });
    const config: LlmConfigFile = {
      activeProviderId: "anthropic",
      activeModel: "claude-opus-4-7",
      providers: [
        {
          providerId: "anthropic",
          label: "Anthropic",
          baseUrl: "https://api.anthropic.com/v1",
          apiStyle: "anthropic-messages",
          defaultModel: "claude-sonnet-4-6",
        },
      ],
    };
    const service = new LlmService(config, process.env, {
      secretStore: createNoopSecretStore(),
      modelMetadataPath: manifestPath,
    });

    const runtime = service.getRuntimeConfig();
    // Top-level uses activeModel (opus): outputTokenLimit 64_000
    expect(runtime.activeModelOutputTokenLimit).toBe(64_000);
    // Per-provider for the active provider ALSO uses activeModel: 64_000 (NOT defaultModel sonnet's 32_000)
    const activeProvider = runtime.providers.find((p) => p.providerId === "anthropic");
    expect(activeProvider?.activeModelOutputTokenLimit).toBe(64_000);
    expect(activeProvider?.activeModelContextWindow).toBe(1_000_000);
  });

  it("loads manifest from GOATCITADEL_LLM_MODEL_METADATA_PATH when option not set", () => {
    const manifestPath = writeManifest(tmp, {
      "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
    });
    const service = new LlmService(
      buildAnthropicConfig(),
      { GOATCITADEL_LLM_MODEL_METADATA_PATH: manifestPath } as NodeJS.ProcessEnv,
      { secretStore: createNoopSecretStore() },
    );
    const config = service.getRuntimeConfig();
    expect(config.activeModelContextWindow).toBe(1_000_000);
    expect(config.activeModelOutputTokenLimit).toBe(32_000);
  });

  it("loads the repo-root manifest when constructed from a package cwd without explicit metadata options", () => {
    const service = new LlmService(buildAnthropicConfig(), {} as NodeJS.ProcessEnv, {
      secretStore: createNoopSecretStore(),
    });
    const config = service.getRuntimeConfig();
    expect(config.activeModelContextWindow).toBe(1_000_000);
    expect(config.activeModelOutputTokenLimit).toBe(32_000);
  });

  it("loads manifest from configFilePath-colocated default when neither option nor env set", () => {
    const fakeConfigPath = join(tmp, "llm-providers.json");
    writeFileSync(fakeConfigPath, JSON.stringify({ activeProviderId: "anthropic", providers: [] }));
    writeFileSync(
      join(tmp, "llm-model-metadata.json"),
      JSON.stringify({
        version: 1,
        entries: {
          "anthropic/claude-opus-4-7": { contextWindow: 1_000_000, outputTokenLimit: 32_000 },
        },
      }),
    );
    const service = new LlmService(buildAnthropicConfig(), {} as NodeJS.ProcessEnv, {
      secretStore: createNoopSecretStore(),
      configFilePath: fakeConfigPath,
    });
    const config = service.getRuntimeConfig();
    expect(config.activeModelContextWindow).toBe(1_000_000);
    expect(config.activeModelOutputTokenLimit).toBe(32_000);
  });
});
