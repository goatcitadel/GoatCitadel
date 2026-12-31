import {
  describeClaudeCodeCliLoginGuidance,
  type LlamaCppRuntimeStatus,
  type LlmProviderAuthMode,
  type LlmProviderOAuthStatus,
} from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";
import { createNoopSecretStore } from "../test/llm-fixtures.js";
import {
  buildPreviewPrefs,
  createRoutingDecisionFingerprint,
  preflightChatRoute,
  resolveChatRouteDescriptor,
} from "./chat-route-resolution.js";
import { LlmService } from "./llm-service.js";
import { codexSignInProblem } from "./openai-codex-sign-in-problem.js";

function createHost(input?: {
  sessionPrefs?: {
    providerId?: string;
    model?: string;
    mode?: "chat" | "cowork" | "code";
    webMode?: "auto" | "off" | "quick" | "deep";
    thinkingLevel?: "minimal" | "standard" | "extended";
  };
  runtime?: {
    activeProviderId?: string;
    activeModel?: string;
    providers?: Array<{
      providerId: string;
      label: string;
      defaultModel?: string;
      hasApiKey?: boolean;
      baseUrl?: string;
      capabilities?: { toolCalling: boolean };
      authMode?: LlmProviderAuthMode;
      oauthStatus?: LlmProviderOAuthStatus;
    }>;
  };
  fallbacks?: Array<{ providerId: string; model: string }>;
  listModels?: Array<{ id: string }> | Error;
  liveCatalog?: Record<string, string[]>;
  catalogStale?: boolean;
}) {
  return {
    storage: {
      chatSessionPrefs: {
        ensure: vi.fn(() => ({
          sessionId: "session-1",
          mode: input?.sessionPrefs?.mode ?? "cowork",
          planningMode: "off",
          providerId: input?.sessionPrefs?.providerId,
          model: input?.sessionPrefs?.model,
          webMode: input?.sessionPrefs?.webMode ?? "auto",
          memoryMode: "auto",
          thinkingLevel: input?.sessionPrefs?.thinkingLevel ?? "extended",
          toolAutonomy: "safe_auto",
          orchestrationEnabled: true,
          orchestrationIntensity: "balanced",
          orchestrationVisibility: "expandable",
          orchestrationProviderPreference: "balanced",
          orchestrationReviewDepth: "standard",
          orchestrationParallelism: "parallel",
          codeAutoApply: "manual",
          createdAt: "2026-04-20T00:00:00.000Z",
          updatedAt: "2026-04-20T00:00:00.000Z",
        })),
      },
    },
    llmService: {
      withPublicCodexStatusSnapshot: vi.fn(async (read: () => unknown) => read()),
      getCachedModelAvailability: vi.fn((providerId: string, model: string) => {
        const models = input?.liveCatalog?.[providerId];
        return models
          ? models.includes(model)
            ? input?.catalogStale
              ? "stale_available"
              : "available"
            : input?.catalogStale
              ? "stale_unavailable"
              : "unavailable"
          : "unverified";
      }),
      getRuntimeConfig: vi.fn(() => ({
        activeProviderId: input?.runtime?.activeProviderId !== undefined ? input.runtime.activeProviderId : "openai",
        activeModel: input?.runtime?.activeModel !== undefined ? input.runtime.activeModel : "gpt-5.4-mini",
        providers: input?.runtime?.providers ?? [
          {
            providerId: "openai",
            label: "OpenAI",
            defaultModel: "gpt-5.4-mini",
            hasApiKey: true,
            baseUrl: "https://api.openai.com/v1",
          },
          {
            providerId: "ollama",
            label: "Ollama",
            defaultModel: "llama3.2",
            hasApiKey: false,
            baseUrl: "http://127.0.0.1:11434/v1",
          },
        ],
      })),
    },
    resolveFallbackTargets: vi.fn(() => input?.fallbacks ?? []),
    listLlmModels: vi.fn(async () => {
      if (input?.listModels instanceof Error) {
        throw input.listModels;
      }
      return input?.listModels ?? [{ id: "llama3.2" }];
    }),
    requireChatTurnContext: vi.fn(async () => ({
      trace: { sessionId: "session-1" },
    })),
  };
}

describe("the settings a route is checked with", () => {
  const saved = { providerId: "openai", model: "chosen", thinkingLevel: "deep" } as Parameters<
    typeof buildPreviewPrefs
  >[0];
  const check = (named: { providerId?: string; model?: string }) =>
    buildPreviewPrefs(saved, { action: "send", ...named });

  it("are the saved ones where the request names none", () => {
    expect(check({})).toMatchObject(saved);
    expect(check({ providerId: "openai" })).toMatchObject(saved);
    expect(check({ model: "other" })).toMatchObject({ ...saved, model: "other" });
  });

  it("don't give another provider the saved model", () => {
    const { providerId, model } = check({ providerId: "google" });
    expect({ providerId, model }).toEqual({ providerId: "google", model: undefined });
  });
});

describe("chat-route-resolution", () => {
  describe("managed Qwen reachability", () => {
    const model = "Qwen4-35B-A3B";
    const baseUrl = "http://127.0.0.1:8080/v1";
    const input = { action: "send" as const, providerId: "llamacpp", model };

    function managedHost(options: { proxy?: boolean; denyHost?: boolean } = {}) {
      const status: LlamaCppRuntimeStatus = {
        enabled: true,
        healthy: true,
        desiredState: "running",
        processState: "running",
        pid: 5312,
        activeModelId: model,
        launchProfile: "qwen4-shared-cache",
        cacheWarmup: "completed",
        baseUrl,
        updatedAt: new Date().toISOString(),
        leaseDiagnostics: {
          ownership: "owned",
          state: "persistent",
          activeLeaseCount: 0,
          purposes: [],
          persistentDemand: { api: true, manual: false, autostart: false },
          evidence: { lastProbe: { healthy: true, at: new Date().toISOString() } },
        },
      };
      const reserve = vi.fn();
      const secretStore = createNoopSecretStore();
      const secretLookup = vi.spyOn(secretStore, "getProviderApiKey");
      const llmService = new LlmService(
        {
          activeProviderId: "llamacpp",
          activeModel: model,
          providers: [
            {
              providerId: "llamacpp",
              label: "llama.cpp",
              baseUrl,
              apiStyle: "openai-chat-completions",
              defaultModel: model,
              ...(options.proxy ? { request: { proxy: { url: "https://proxy.example.com" } } } : {}),
            },
          ],
        },
        {},
        {
          secretStore,
          networkAllowlist: options.denyHost ? ["example.com"] : [],
          managedChat: { status: () => status, reserve },
        },
      );
      const host = { ...createHost({ listModels: [] }), llmService };
      return { host, status, secretLookup, reserve };
    }

    it("reserves only when the resolved preference selects the warmed local model", async () => {
      const { host, reserve } = managedHost();
      await preflightChatRoute(host as never, "session-1", {
        action: "send",
        prefsOverride: { providerId: "openai", model: "cloud" },
      });
      expect(reserve).not.toHaveBeenCalled();
      await preflightChatRoute(host as never, "session-1", {
        action: "send",
        prefsOverride: { providerId: "llamacpp", model },
      });
      expect(reserve).toHaveBeenCalledOnce();
    });

    it("uses the owner's fresh health and warm-up on preflight and send, and rechecks after stop", async () => {
      const { host, status, secretLookup } = managedHost();
      for (let pass = 0; pass < 2; pass++) {
        await expect(preflightChatRoute(host as never, "session-1", input)).resolves.toMatchObject({
          effectiveProviderId: "llamacpp",
          effectiveModel: model,
          runtimeReachability: "reachable",
        });
      }
      expect(host.listLlmModels).not.toHaveBeenCalled();
      expect(secretLookup).not.toHaveBeenCalled();
      status.desiredState = "stopped";
      await expect(preflightChatRoute(host as never, "session-1", input)).resolves.toMatchObject({
        runtimeReachability: "models_unavailable",
      });
      expect(host.listLlmModels).toHaveBeenCalledOnce();
    });

    it.each([
      ["wrong model", { activeModelId: "other" }],
      ["wrong port", { baseUrl: "http://127.0.0.1:8081/v1" }],
      ["not warmed", { cacheWarmup: "unavailable" }],
      ["no ownership evidence", { leaseDiagnostics: undefined }],
      ["missing PID", { pid: undefined }],
    ] as const)("uses normal model discovery for %s", async (_reason, change) => {
      const { host, status } = managedHost();
      Object.assign(status, change);
      const result = await preflightChatRoute(host as never, "session-1", input);
      expect(host.listLlmModels).toHaveBeenCalledWith("llamacpp");
      expect(result.runtimeReachability).toBe("models_unavailable");
    });

    it.each([
      ["external", { ownership: "external" }],
      ["starting", { state: "starting" }],
      ["failed probe", { evidence: { lastProbe: { healthy: false, at: new Date().toISOString() } } }],
      ["old probe", { evidence: { lastProbe: { healthy: true, at: new Date(0).toISOString() } } }],
    ] as const)("requires current lease evidence for %s", async (_reason, change) => {
      const { host, status } = managedHost();
      Object.assign(status.leaseDiagnostics!, change);
      const result = await preflightChatRoute(host as never, "session-1", input);
      expect(host.listLlmModels).toHaveBeenCalledWith("llamacpp");
      expect(result.runtimeReachability).toBe("models_unavailable");
    });

    it("retains configured transport and network policy checks", async () => {
      const proxied = managedHost({ proxy: true });
      await preflightChatRoute(proxied.host as never, "session-1", input);
      expect(proxied.host.listLlmModels).toHaveBeenCalledWith("llamacpp");
      const denied = managedHost({ denyHost: true });
      const result = await preflightChatRoute(denied.host as never, "session-1", input);
      expect(result.runtimeReachability).toBe("unreachable");
      expect(denied.host.listLlmModels).not.toHaveBeenCalled();
    });
  });

  it("only reuses the freshly saved local route for its own session", async () => {
    const host = createHost({ sessionPrefs: { providerId: "llamacpp", model: "Qwen" } });
    const saved = host.storage.chatSessionPrefs.ensure();
    host.storage.chatSessionPrefs.ensure.mockClear();
    const input = { action: "send" as const, providerId: "llamacpp", model: "Qwen" };
    const current = await resolveChatRouteDescriptor(host as never, "session-1", input, saved as never);
    expect(host.storage.chatSessionPrefs.ensure).not.toHaveBeenCalled();
    expect(await resolveChatRouteDescriptor(host as never, "session-1", input)).toEqual(current);
    await resolveChatRouteDescriptor(host as never, "session-2", input, saved as never);
    expect(host.storage.chatSessionPrefs.ensure).toHaveBeenCalledTimes(2);
  });
  it("reads alternatives for local file requests without probing cloud status for ordinary chat", async () => {
    const ollama = {
      providerId: "ollama",
      label: "Ollama",
      defaultModel: "llama3.2",
      hasApiKey: false,
      baseUrl: "http://127.0.0.1:11434/v1",
      capabilities: { toolCalling: false },
    };
    const base = createHost({
      runtime: {
        providers: [
          ollama,
          { providerId: "openai", label: "OpenAI", hasApiKey: true, baseUrl: "https://api.openai.com/v1" },
        ],
      },
    });
    const host = {
      ...base,
      llmService: {
        ...base.llmService,
        getLocalChatRuntime: () => ({
          activeProviderId: "ollama",
          activeModel: "llama3.2",
          providers: [ollama],
        }),
      },
    };
    const input = { action: "send" as const, providerId: "ollama", model: "llama3.2" };
    await preflightChatRoute(host as never, "session-1", { ...input, content: "Hello!" });
    expect(host.llmService.getRuntimeConfig).not.toHaveBeenCalled();
    const result = await preflightChatRoute(host as never, "session-1", { ...input, content: "Create a PDF report." });
    expect(result.fileOutputNotice?.alternatives).toEqual([{ providerId: "openai", label: "OpenAI" }]);
    expect(result.effectiveProviderId).toBe("ollama");
  });

  it("probes only the explicit loopback runtime unless a fallback is configured", async () => {
    const base = createHost();
    const runtime = base.llmService.getRuntimeConfig();
    const local = vi.fn(() => ({ ...runtime, providers: runtime.providers.filter((p) => p.providerId === "ollama") }));
    const presence = vi.fn();
    const host = {
      ...base,
      llmService: { ...base.llmService, getLocalChatRuntime: local, ensureKnownKeychainPresence: presence },
    };
    const input = { action: "send" as const, providerId: "ollama", model: "llama3.2" };
    await expect(preflightChatRoute(host as never, "session-1", input)).resolves.toMatchObject({
      runtimeReachability: "reachable",
      effectiveProviderId: "ollama",
    });
    expect(local).toHaveBeenCalledWith("ollama");
    expect(host.listLlmModels).toHaveBeenCalledWith("ollama");
    expect(presence).not.toHaveBeenCalled();
    expect(host.llmService.withPublicCodexStatusSnapshot).not.toHaveBeenCalled();
    await preflightChatRoute(host as never, "session-1", {
      ...input,
      providerFallback: { providerId: "openai", model: "gpt-5.4-mini", allowLocalToCloud: true },
    });
    expect(local).toHaveBeenCalledTimes(1);
    expect(presence).toHaveBeenCalledOnce();
  });

  it("waits for known keychain keys so a chat can use any connected provider, not only the active one", async () => {
    const base = createHost();
    const order: string[] = [];
    const readRuntime = base.llmService.getRuntimeConfig;
    const host = {
      ...base,
      llmService: {
        ...base.llmService,
        ensureKnownKeychainPresence: vi.fn(async () => void order.push("presence")),
        getRuntimeConfig: vi.fn((options: unknown) => {
          order.push("runtime");
          return readRuntime(options as never);
        }),
      },
    };
    await preflightChatRoute(host as never, "session-1", { action: "send" });
    expect(order.slice(0, 2)).toEqual(["presence", "runtime"]);
    expect(host.llmService.getRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({ includeKnownKeychainPresence: true }),
    );
  });

  it("preserves LLM and optional preflight owner receivers", async () => {
    const base = createHost();
    const refresh = vi.fn();
    const host = { ...base, llmService: { ...base.llmService, refreshModelCatalogInBackground: refresh } };
    await preflightChatRoute(host as never, "session-1", { action: "retry", turnId: "turn-1" });
    expect(host.requireChatTurnContext.mock.contexts).toEqual([host]);
    expect(host.requireChatTurnContext).toHaveBeenCalledWith("session-1", "turn-1");
    expect(host.llmService.withPublicCodexStatusSnapshot.mock.contexts).toEqual([host.llmService]);
    expect(host.llmService.getRuntimeConfig.mock.contexts).toEqual([host.llmService]);
    expect(host.llmService.getCachedModelAvailability.mock.contexts).toEqual([host.llmService]);
    expect(refresh.mock.contexts).toEqual([host.llmService]);
    expect(refresh).toHaveBeenCalledWith("openai");

    const local = createHost({ runtime: { activeProviderId: "ollama", activeModel: "llama3.2" } });
    await expect(preflightChatRoute(local as never, "session-1", { action: "send" })).resolves.toMatchObject({
      runtimeReachability: "reachable",
    });
    expect(local.listLlmModels.mock.contexts).toEqual([local]);
  });

  it("leaves reachability unverified when optional model and turn readers are absent", async () => {
    const base = createHost({ runtime: { activeProviderId: "ollama", activeModel: "llama3.2" } });
    const host = {
      storage: base.storage,
      llmService: base.llmService,
      resolveFallbackTargets: base.resolveFallbackTargets,
    };
    await expect(
      preflightChatRoute(host as never, "session-1", { action: "edit", turnId: "turn-1" }),
    ).resolves.toMatchObject({
      runtimeClass: "local",
      runtimeReachability: "not_checked",
      blockedReason: undefined,
    });
  });

  it("rejects a foreign turn before resolving a route or probing a runtime", async () => {
    const host = createHost();
    const error = new Error("turn belongs to another session");
    host.requireChatTurnContext.mockRejectedValueOnce(error);
    await expect(preflightChatRoute(host as never, "session-1", { action: "edit", turnId: "foreign" })).rejects.toBe(
      error,
    );
    expect(host.llmService.getRuntimeConfig).not.toHaveBeenCalled();
    expect(host.listLlmModels).not.toHaveBeenCalled();
  });

  it("normalizes a foreign model onto the selected provider default", async () => {
    const host = createHost({
      sessionPrefs: {
        providerId: "openai",
        model: "claude-sonnet-4-6",
      },
    });

    const result = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      prefsOverride: {
        providerId: "openai",
        model: "claude-sonnet-4-6",
      },
    });

    expect(result.selectionSource).toBe("session");
    expect(result.requestedProviderId).toBe("openai");
    expect(result.requestedModel).toBe("claude-sonnet-4-6");
    expect(result.effectiveModel).toBe("gpt-5.4-mini");
    expect(result.normalizationReason).toContain("Model changed from claude-sonnet-4-6 to gpt-5.4-mini");
  });

  it("predicts local-to-cloud fallback when the global route can cross boundaries", async () => {
    const host = createHost({
      runtime: {
        activeProviderId: "ollama",
        activeModel: "llama3.2",
      },
      fallbacks: [{ providerId: "openai", model: "gpt-5.4-mini" }],
    });

    const result = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
    });

    expect(result.selectionSource).toBe("global");
    expect(result.fallbackPolicy).toBe("off");
    expect(result.fallbackResult).toBe("not_applicable");
    expect(result.degradedReason).toBeUndefined();
  });

  it("keeps sends on the preflight route without resolving a capability profile", async () => {
    const host = createHost({
      runtime: { activeProviderId: "ollama", activeModel: "llama3.2" },
      fallbacks: [{ providerId: "openai", model: "gpt-5.4-mini" }],
    }) as ReturnType<typeof createHost> & { resolveCapabilityPreflight: ReturnType<typeof vi.fn> };
    host.resolveCapabilityPreflight = vi.fn(async () => ({
      schemaVersion: "chat.turn.capability-profile.v1",
      fingerprint: "a".repeat(64),
      contentHash: "b".repeat(64),
      providerId: "ollama",
      model: "llama3.2",
      fallbackCount: 0,
      selectedTools: [],
      trustedSkills: [],
      memory: {
        mode: "auto",
        retrievalMode: "standard",
        workspaceId: "default",
        sessionId: "session-1",
        contextManifestRef: `chat-memory-scope:${"c".repeat(64)}`,
        writeApprovalRequired: true,
      },
      approval: {
        mode: "approve_all",
        selectedToolCount: 0,
        toolsRequiringApproval: [],
        approvalGranted: false,
      },
      authReadiness: [],
      blockedReasons: [],
    }));

    const result = await preflightChatRoute(host as never, "session-1", {
      action: "send",
      content: "Use only the frozen route.",
    });

    expect(result.fallbackPolicy).toBe("off");
    expect(result.fallbackResult).toBe("not_applicable");
    expect(result.degradedReason).toBeUndefined();
    expect(result.capabilityProfile).toBeUndefined();
    expect(result.decision.capabilityFingerprint).toBeUndefined();
    expect(host.resolveCapabilityPreflight).not.toHaveBeenCalled();
  });

  it.each(["retry", "edit"] as const)("keeps a content-free %s preflight on its selected provider", async (action) => {
    const host = createHost({
      runtime: { activeProviderId: "ollama", activeModel: "llama3.2" },
      fallbacks: [{ providerId: "openai", model: "gpt-5.4-mini" }],
    });
    const result = await preflightChatRoute(host as never, "session-1", { action, turnId: "source-turn" });
    expect(result.fallbackPolicy).toBe("off");
    expect(result.fallbackResult).toBe("not_applicable");
    expect(result.degradedReason).toBeUndefined();
  });

  it("blocks when a local runtime is unreachable during preflight", async () => {
    const host = createHost({
      runtime: {
        activeProviderId: "ollama",
        activeModel: "llama3.2",
      },
      listModels: new Error("ECONNREFUSED"),
    });

    const result = await preflightChatRoute(host as never, "session-1", {
      action: "send",
    });

    expect(result.runtimeClass).toBe("local");
    expect(result.runtimeReachability).toBe("unreachable");
    expect(result.blockedReason).toContain("runtime could not be reached");
  });

  it("does not classify public hosts with private-address prefixes as local", async () => {
    for (const baseUrl of [
      "http://localhost.evil.test",
      "http://10.evil.test",
      "http://192.168.evil.test",
      "http://172.20.evil.test",
    ]) {
      const host = createHost({
        runtime: {
          activeProviderId: "custom",
          activeModel: "model-1",
          providers: [{ providerId: "custom", label: "Custom", baseUrl, defaultModel: "model-1", hasApiKey: false }],
        },
      });
      const result = await resolveChatRouteDescriptor(host as never, "session-1", { action: "send" });
      expect(result.runtimeClass).toBe("cloud");
      expect(result.blockedReason).toContain("Add an API key");
    }
  });

  it("uses selected turn context validation for retry/edit preflight requests", async () => {
    const host = createHost();

    await preflightChatRoute(host as never, "session-1", {
      action: "retry",
      turnId: "turn-1",
    });

    expect(host.requireChatTurnContext).toHaveBeenCalledWith("session-1", "turn-1");
  });

  it("blocks missing, unknown, unauthenticated, and model-less provider routes before dispatch", async () => {
    expect(
      await resolveChatRouteDescriptor(
        createHost({
          sessionPrefs: { providerId: undefined, model: undefined },
          runtime: {
            activeProviderId: "",
            activeModel: "",
            providers: [],
          },
        }) as never,
        "session-1",
        { action: "send" },
      ),
    ).toEqual(
      expect.objectContaining({
        runtimeClass: "unknown",
        blockedReason: expect.stringContaining("No model provider is configured"),
      }),
    );

    expect(
      await resolveChatRouteDescriptor(createHost() as never, "session-1", {
        action: "send",
        providerId: "missing-provider",
      }),
    ).toEqual(
      expect.objectContaining({
        effectiveProviderId: "missing-provider",
        runtimeClass: "unknown",
        blockedReason: "Unknown model provider: missing-provider.",
      }),
    );

    expect(
      await resolveChatRouteDescriptor(
        createHost({
          runtime: {
            activeProviderId: "anthropic",
            activeModel: "claude-sonnet-4-6",
            providers: [
              {
                providerId: "anthropic",
                label: "Anthropic",
                defaultModel: "claude-sonnet-4-6",
                hasApiKey: false,
                baseUrl: "https://api.anthropic.com/v1",
              },
            ],
          },
        }) as never,
        "session-1",
        { action: "send" },
      ),
    ).toEqual(
      expect.objectContaining({
        runtimeClass: "cloud",
        blockedReason: "Anthropic is not configured yet. Add an API key before using it.",
      }),
    );

    expect(
      await resolveChatRouteDescriptor(
        createHost({
          sessionPrefs: { providerId: "openai", model: "claude-sonnet-4-6" },
          runtime: {
            activeProviderId: "openai",
            activeModel: "",
            providers: [
              {
                providerId: "openai",
                label: "OpenAI",
                hasApiKey: true,
                baseUrl: "https://api.openai.com/v1",
              },
            ],
          },
        }) as never,
        "session-1",
        { action: "send", providerId: "openai", model: "claude-sonnet-4-6" },
      ),
    ).toEqual(
      expect.objectContaining({
        effectiveModel: undefined,
        blockedReason: "Model claude-sonnet-4-6 belongs to anthropic; choose a openai model first.",
      }),
    );
  });

  it.each([
    ["nobody signed in", undefined, "Connect ChatGPT in Settings > Models"],
    ["no keychain", codexSignInProblem("no_keychain"), "has no keychain"],
    ["a sign-in that could not be read", codexSignInProblem("unreadable"), "Try again in a moment"],
    ["a sign-in that no longer works", codexSignInProblem("unusable"), "Reconnect ChatGPT"],
  ])("says what is wrong with a ChatGPT sign-in instead of asking for an API key: %s", async (_case, problem, hint) => {
    const route = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "openai-codex",
          activeModel: "gpt-5.5",
          providers: [
            {
              providerId: "openai-codex",
              label: "OpenAI Codex",
              defaultModel: "gpt-5.5",
              hasApiKey: false,
              authMode: "codex-oauth",
              oauthStatus: { connected: false, problem },
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send" },
    );
    expect(route.blockedReason).toContain(hint);
    expect(route.blockedReason).not.toContain("API key");
    if (problem) expect(route.blockedReason).toBe(problem.message);
  });

  it("points a missing provider at the real Settings destination", async () => {
    const route = await resolveChatRouteDescriptor(
      createHost({
        sessionPrefs: { providerId: undefined, model: undefined },
        runtime: { activeProviderId: "", activeModel: "", providers: [] },
      }) as never,
      "session-1",
      { action: "send" },
    );

    expect(route.blockedReason).toContain("Settings → Providers & models");
    // Mission Control has no "Configure" destination; clients echo this text.
    expect(route.blockedReason).not.toContain("Configure");
  });

  it("normalizes an unsupported bare GPT model on the explicitly selected OpenAI Codex provider", async () => {
    const route = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "openai-codex",
          activeModel: "gpt-5.5",
          providers: [
            {
              providerId: "openai-codex",
              label: "OpenAI Codex (ChatGPT OAuth)",
              defaultModel: "gpt-5.5",
              hasApiKey: true,
              baseUrl: "https://chatgpt.com/backend-api/codex",
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send", providerId: "openai-codex", model: "gpt-5.4" },
    );

    expect(route).toEqual(
      expect.objectContaining({
        effectiveProviderId: "openai-codex",
        effectiveModel: "gpt-5.5",
        blockedReason: undefined,
        normalizationReason: expect.stringContaining("cannot run gpt-5.4"),
      }),
    );
  });

  it("uses a fresh account catalog for new and removed models", async () => {
    const host = createHost({
      runtime: {
        activeProviderId: "openai-codex",
        activeModel: "gpt-5.4",
        providers: [
          {
            providerId: "openai-codex",
            label: "OpenAI Codex",
            defaultModel: "gpt-5.5",
            hasApiKey: true,
            baseUrl: "https://chatgpt.com/backend-api/codex",
          },
        ],
      },
      liveCatalog: { "openai-codex": ["gpt-new"] },
    });
    const added = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      providerId: "openai-codex",
      model: "gpt-new",
    });
    expect(added).toMatchObject({ effectiveModel: "gpt-new", blockedReason: undefined });

    const removed = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      providerId: "openai-codex",
      model: "gpt-5.4",
    });
    expect(removed).toMatchObject({
      effectiveModel: undefined,
      blockedReason: expect.stringContaining("no longer listed"),
    });

    const removedDefault = await resolveChatRouteDescriptor(host as never, "session-1", { action: "send" });
    expect(removedDefault).toMatchObject({
      effectiveModel: undefined,
      blockedReason: expect.stringContaining("Choose an available model"),
    });
  });

  it("keeps stale catalog membership distinct from a newly verified removal", async () => {
    const host = createHost({
      runtime: {
        activeProviderId: "openai-codex",
        activeModel: "gpt-5.4",
        providers: [
          {
            providerId: "openai-codex",
            label: "OpenAI Codex",
            defaultModel: "gpt-5.5",
            hasApiKey: true,
            baseUrl: "https://chatgpt.com/backend-api/codex",
          },
        ],
      },
      liveCatalog: { "openai-codex": ["gpt-new"] },
      catalogStale: true,
    });
    const kept = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      providerId: "openai-codex",
      model: "gpt-new",
    });
    expect(kept.effectiveModel).toBe("gpt-new");
    const absent = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      providerId: "openai-codex",
      model: "gpt-5.4",
    });
    expect(absent.blockedReason).toContain("last known model list");
    expect(absent.blockedReason).toContain("Refresh the catalog");
  });

  it("normalizes google model ids and keeps cross-provider fallback off", async () => {
    const google = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "google",
          activeModel: "gemini-2.5-flash",
          providers: [
            {
              providerId: "google",
              label: "Google",
              defaultModel: "gemini-2.5-flash",
              hasApiKey: true,
              baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send", providerId: "google", model: "gemini-2.5-pro" },
    );
    expect(google.effectiveModel).toBe("models/gemini-2.5-pro");

    const googlePrefixed = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "google",
          activeModel: "models/gemini-2.5-flash",
          providers: [
            {
              providerId: "google",
              label: "Google",
              defaultModel: "models/gemini-2.5-flash",
              hasApiKey: true,
              baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send", providerId: "google", model: "models/gemini-2.5-flash" },
    );
    expect(googlePrefixed.effectiveModel).toBe("models/gemini-2.5-flash");

    const googleNonGemini = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "google",
          activeModel: "text-bison",
          providers: [
            {
              providerId: "google",
              label: "Google",
              defaultModel: "text-bison",
              hasApiKey: true,
              baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send", providerId: "google", model: " text-bison " },
    );
    expect(googleNonGemini.effectiveModel).toBe("text-bison");

    const providerDefaultWhenInactive = await resolveChatRouteDescriptor(
      createHost({
        sessionPrefs: { providerId: "anthropic" },
        runtime: {
          activeProviderId: "openai",
          activeModel: "gpt-5.4",
          providers: [
            {
              providerId: "openai",
              label: "OpenAI",
              defaultModel: "gpt-5.4",
              hasApiKey: true,
              baseUrl: "https://api.openai.com/v1",
            },
            {
              providerId: "anthropic",
              label: "Anthropic",
              defaultModel: "claude-sonnet-4-6",
              hasApiKey: true,
              baseUrl: "https://api.anthropic.com/v1",
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send", providerId: "anthropic" },
    );
    expect(providerDefaultWhenInactive.effectiveModel).toBe("claude-sonnet-4-6");

    const missingModel = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "openai",
          activeModel: "",
          providers: [
            {
              providerId: "openai",
              label: "OpenAI",
              hasApiKey: true,
              baseUrl: "https://api.openai.com/v1",
            },
          ],
        },
      }) as never,
      "session-1",
      { action: "send" },
    );
    expect(missingModel.blockedReason).toBe("No model is configured for OpenAI. Select a model first.");

    const sameBoundary = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "openai",
          activeModel: "gpt-5.4",
          providers: [
            {
              providerId: "openai",
              label: "OpenAI",
              defaultModel: "gpt-5.4",
              hasApiKey: true,
              baseUrl: "https://api.openai.com/v1",
            },
            {
              providerId: "anthropic",
              label: "Anthropic",
              defaultModel: "claude-sonnet-4-6",
              hasApiKey: true,
              baseUrl: "https://api.anthropic.com/v1",
            },
          ],
        },
        fallbacks: [{ providerId: "anthropic", model: "claude-sonnet-4-6" }],
      }) as never,
      "session-1",
      { action: "send" },
    );
    expect(sameBoundary).toEqual(
      expect.objectContaining({
        fallbackPolicy: "off",
        fallbackResult: "not_applicable",
        degradedReason: undefined,
      }),
    );

    const cloudToLocal = await resolveChatRouteDescriptor(
      createHost({
        runtime: {
          activeProviderId: "openai",
          activeModel: "gpt-5.4",
          providers: [
            {
              providerId: "openai",
              label: "OpenAI",
              defaultModel: "gpt-5.4",
              hasApiKey: true,
              baseUrl: "https://api.openai.com/v1",
            },
            {
              providerId: "ollama",
              label: "Ollama",
              defaultModel: "llama3.2",
              hasApiKey: false,
              baseUrl: "http://127.0.0.1:11434/v1",
            },
          ],
        },
        fallbacks: [{ providerId: "ollama", model: "llama3.2" }],
      }) as never,
      "session-1",
      { action: "send" },
    );
    expect(cloudToLocal).toEqual(
      expect.objectContaining({
        fallbackPolicy: "off",
        fallbackResult: "not_applicable",
        degradedReason: undefined,
      }),
    );
  });

  it("preflights local runtimes with empty model lists and uses stable fingerprints", async () => {
    const host = createHost({
      runtime: {
        activeProviderId: "ollama",
        activeModel: "llama3.2",
      },
      listModels: [],
    });

    const preflight = await preflightChatRoute(host as never, "session-1", { action: "send" });

    expect(preflight).toEqual(
      expect.objectContaining({
        runtimeClass: "local",
        runtimeReachability: "models_unavailable",
        blockedReason: "No models are currently available for Ollama.",
      }),
    );

    const base = {
      action: "send" as const,
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4",
      effectiveProviderId: "openai",
      effectiveModel: "gpt-5.4",
      selectionSource: "manual" as const,
      fallbackPolicy: "off" as const,
      fallbackResult: "not_applicable" as const,
      runtimeReachability: "not_checked" as const,
      runtimeClass: "cloud" as const,
      issuedAt: "2026-05-14T00:00:00.000Z",
      expiresAt: "2026-05-14T00:00:30.000Z",
    };
    expect(createRoutingDecisionFingerprint(base)).toBe(
      createRoutingDecisionFingerprint({
        ...base,
        issuedAt: "2026-05-14T00:01:00.000Z",
        expiresAt: "2026-05-14T00:01:30.000Z",
      }),
    );
    expect(
      createRoutingDecisionFingerprint({
        ...base,
        requestedModel: ["gpt-5.4", "backup"] as never,
      }),
    ).toEqual(expect.any(String));
  });
});

describe("opt-in provider fallback preflight", () => {
  function enabledHost() {
    return { ...createHost(), isFeatureEnabled: vi.fn(async () => true) };
  }
  it("preserves the order of eligible backups and skips local-to-cloud targets without consent", async () => {
    const host = {
      ...createHost({ runtime: { activeProviderId: "ollama", activeModel: "llama3.2" } }),
      isFeatureEnabled: async () => true,
    };
    const blocked = { providerId: "openai", model: "gpt-5.4", allowLocalToCloud: false };
    const local = { providerId: "ollama", model: "llama3.1", allowLocalToCloud: false };
    const allowed = { providerId: "openai", model: "gpt-5.4-mini", allowLocalToCloud: true };
    const prefs = host.storage.chatSessionPrefs.ensure();
    host.storage.chatSessionPrefs.ensure.mockReturnValue({
      ...prefs,
      providerFallbacks: [blocked, local, allowed],
      providerFallback: blocked,
    } as never);
    const result = await preflightChatRoute(host as never, "session-1", { action: "send" });
    expect(result.fallbackTargets).toEqual([
      { providerId: local.providerId, model: local.model },
      { providerId: allowed.providerId, model: allowed.model },
    ]);
    expect(result.providerFallback).toEqual(local);
    host.storage.chatSessionPrefs.ensure.mockReturnValue({
      ...prefs,
      providerFallbacks: [blocked, allowed, local],
      providerFallback: blocked,
    } as never);
    const reordered = await preflightChatRoute(host as never, "session-1", { action: "send" });
    expect(reordered.decision.fingerprint).not.toBe(result.decision.fingerprint);
  });

  it("arms only one operator-selected target and fingerprints target plus consent", async () => {
    const host = enabledHost();
    const preference = { providerId: "ollama", model: "llama3.2", allowLocalToCloud: false };
    const result = await preflightChatRoute(host as never, "session-1", {
      action: "send",
      providerFallback: preference,
    });
    expect(result).toMatchObject({
      fallbackPolicy: "armed",
      fallbackResult: "cloud_to_local",
      providerFallback: preference,
    });
    expect(result.decision.providerFallback).toEqual(preference);
    expect(
      createRoutingDecisionFingerprint({
        ...result.decision,
        providerFallback: { ...preference, allowLocalToCloud: true },
      }),
    ).not.toBe(result.decision.fingerprint);
    expect(host.resolveFallbackTargets).not.toHaveBeenCalled();
  });
  it("stays off when disabled, missing, same-provider, invalid target, or explicitly cleared", async () => {
    for (const preference of [
      undefined,
      null,
      { providerId: "openai", model: "gpt-5.4-mini", allowLocalToCloud: false },
      { providerId: "missing", model: "none", allowLocalToCloud: false },
    ]) {
      expect(
        (
          await preflightChatRoute(enabledHost() as never, "session-1", {
            action: "send",
            providerFallback: preference,
          })
        ).fallbackPolicy,
      ).toBe("off");
    }
    const host = createHost();
    expect(
      (
        await preflightChatRoute(host as never, "session-1", {
          action: "send",
          providerFallback: { providerId: "ollama", model: "llama3.2", allowLocalToCloud: false },
        })
      ).fallbackPolicy,
    ).toBe("off");
  });
  it("requires explicit local-to-cloud consent", async () => {
    const host = {
      ...createHost({ runtime: { activeProviderId: "ollama", activeModel: "llama3.2" } }),
      isFeatureEnabled: async () => true,
    };
    for (const allowLocalToCloud of [false, true]) {
      const result = await preflightChatRoute(host as never, "session-1", {
        action: "send",
        providerFallback: { providerId: "openai", model: "gpt-5.4-mini", allowLocalToCloud },
      });
      expect(result.fallbackPolicy).toBe(allowLocalToCloud ? "armed" : "off");
      if (allowLocalToCloud) expect(result.fallbackResult).toBe("local_to_cloud");
    }
  });
  it("lets explicit null override a saved session target", async () => {
    const host = enabledHost();
    const saved = host.storage.chatSessionPrefs.ensure();
    host.storage.chatSessionPrefs.ensure.mockReturnValue({
      ...saved,
      providerFallback: { providerId: "ollama", model: "llama3.2", allowLocalToCloud: false },
    } as never);
    expect((await preflightChatRoute(host as never, "session-1", { action: "send" })).fallbackPolicy).toBe("armed");
    expect(
      (await preflightChatRoute(host as never, "session-1", { action: "send", providerFallback: null })).fallbackPolicy,
    ).toBe("off");
  });
});

describe("chat-route-resolution citadel ward route_local", () => {
  function wardHost(
    effect: "route_local" | "deny",
    input?: Parameters<typeof createHost>[0],
    actionPattern = "model.chat.*",
  ) {
    const base = createHost(input);
    const listWards = vi.fn(async () => [{ name: "keep-local", actionPattern, effect }]);
    return {
      ...base,
      storage: {
        ...base.storage,
        workspaces: { find: vi.fn(async () => ({ citadelId: "citadel-ops" })) },
        citadels: { listWards },
      },
      resolveSessionWorkspaceId: vi.fn(async () => "workspace-ops"),
    };
  }

  it("route_local ward keeps a local requested provider", async () => {
    const host = wardHost("route_local");
    const descriptor = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send" as const,
      providerId: "ollama",
      model: "llama3.2",
    });
    expect(descriptor).toMatchObject({
      effectiveProviderId: "ollama",
      effectiveModel: "llama3.2",
      selectionSource: "manual",
      wardReasonCode: "citadel_ward_route_local",
      wardCitadelId: "citadel-ops",
      blockedReason: undefined,
    });
    expect(host.resolveSessionWorkspaceId).toHaveBeenCalledWith("session-1");
    expect(host.storage.workspaces.find).toHaveBeenCalledWith("workspace-ops");
  });

  it("route_local ward switches a cloud request to the available local provider", async () => {
    const host = wardHost("route_local");
    const result = await preflightChatRoute(host as never, "session-1", {
      action: "send",
      providerId: "openai",
      model: "gpt-5.4-mini",
    });
    expect(result).toMatchObject({
      requestedProviderId: "openai",
      requestedModel: "gpt-5.4-mini",
      effectiveProviderId: "ollama",
      effectiveModel: "llama3.2",
      selectionSource: "citadel_ward_route_local",
      runtimeClass: "local",
      fallbackPolicy: "off",
      wardReasonCode: "citadel_ward_route_local",
      wardCitadelId: "citadel-ops",
      blockedReason: undefined,
    });
    expect(result.decision).toMatchObject({
      selectionSource: "citadel_ward_route_local",
      wardReasonCode: "citadel_ward_route_local",
      wardCitadelId: "citadel-ops",
    });
    expect(createRoutingDecisionFingerprint({ ...result.decision, wardCitadelId: "other" })).not.toBe(
      result.decision.fingerprint,
    );
  });

  it("route_local ward with no healthy local provider fails closed", async () => {
    const host = wardHost("route_local", {
      liveCatalog: { openai: ["gpt-5.4-mini"], ollama: [] },
    });
    const descriptor = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      providerId: "openai",
      model: "gpt-5.4-mini",
    });
    expect(host.llmService.getCachedModelAvailability("ollama", "llama3.2")).toBe("unavailable");
    expect(descriptor.blockedReason).toBe(
      "A Citadel Ward requires this chat to stay on a local model, and no local model route is available.",
    );
    expect(descriptor).toMatchObject({
      wardReasonCode: "citadel_ward_route_local_unavailable",
      wardCitadelId: "citadel-ops",
      fallbackPolicy: "off",
      effectiveModel: undefined,
    });
  });

  it("drops a cloud fallback from a kept local route", async () => {
    const host = {
      ...wardHost("route_local"),
      isFeatureEnabled: async () => true,
    };
    const result = await preflightChatRoute(host as never, "session-1", {
      action: "send",
      providerId: "ollama",
      model: "llama3.2",
      providerFallback: { providerId: "openai", model: "gpt-5.4-mini", allowLocalToCloud: true },
    });
    expect(result).toMatchObject({
      fallbackPolicy: "off",
      fallbackResult: "not_applicable",
      providerFallback: undefined,
    });
  });

  it("keeps later local backups when a Ward excludes a consented cloud backup", async () => {
    const host = { ...wardHost("route_local"), isFeatureEnabled: async () => true };
    const cloud = { providerId: "openai", model: "gpt-5.4-mini", allowLocalToCloud: true };
    const local = { providerId: "ollama", model: "llama3.1", allowLocalToCloud: false };
    host.storage.chatSessionPrefs.ensure.mockReturnValue({
      ...host.storage.chatSessionPrefs.ensure(),
      providerFallback: cloud,
      providerFallbacks: [cloud, local],
    } as never);
    const result = await preflightChatRoute(host as never, "session-1", {
      action: "send",
      providerId: "ollama",
      model: "llama3.2",
    });
    expect(result).toMatchObject({
      fallbackTargets: [{ providerId: local.providerId, model: local.model }],
      providerFallback: local,
      fallbackResult: "same_boundary",
      wardReasonCode: "citadel_ward_route_local",
    });
  });

  it("a deny ward on model chat blocks with citadel_ward_deny", async () => {
    const host = wardHost("deny", undefined, "model.chat.openai");
    const descriptor = await resolveChatRouteDescriptor(host as never, "session-1", {
      action: "send",
      providerId: "openai",
      model: "gpt-5.4-mini",
    });
    expect(descriptor).toMatchObject({ wardReasonCode: "citadel_ward_deny", wardCitadelId: "citadel-ops" });
    expect(descriptor.blockedReason).toBeTruthy();
  });

  it("no ward storage leaves routing unchanged", async () => {
    const plain = createHost();
    const withSessionReader = { ...plain, resolveSessionWorkspaceId: vi.fn(async () => "workspace-ops") };
    const descriptor = await resolveChatRouteDescriptor(withSessionReader as never, "session-1", {
      action: "send",
      providerId: "openai",
      model: "gpt-5.4-mini",
    });
    expect(descriptor).toMatchObject({ effectiveProviderId: "openai", selectionSource: "manual" });
    expect(descriptor.wardReasonCode).toBeUndefined();
    expect(descriptor.wardCitadelId).toBeUndefined();
    expect(withSessionReader.resolveSessionWorkspaceId).not.toHaveBeenCalled();
  });

  describe("file output notice", () => {
    const providers = [
      {
        providerId: "claude-code-cli",
        label: "Claude Code CLI (local login)",
        defaultModel: "claude-sonnet-5-5",
        hasApiKey: true,
        baseUrl: "https://api.anthropic.com/v1",
        capabilities: { toolCalling: false },
      },
      {
        providerId: "openai",
        label: "OpenAI",
        defaultModel: "gpt-5.4-mini",
        hasApiKey: true,
        baseUrl: "https://api.openai.com/v1",
        capabilities: { toolCalling: true },
      },
      {
        providerId: "anthropic",
        label: "Anthropic",
        defaultModel: "claude-sonnet-5-5",
        hasApiKey: false,
        baseUrl: "https://api.anthropic.com/v1",
        capabilities: { toolCalling: true },
      },
    ];
    const pdfDraft =
      "Please do some research into the best coding languages for full stack web development and then put it into a report/pdf.";

    it("warns before send when a text-only provider is asked for a file and names providers that can create one", async () => {
      const host = createHost({
        runtime: { activeProviderId: "claude-code-cli", activeModel: "claude-sonnet-5-5", providers },
      });
      const result = await preflightChatRoute(host as never, "session-1", { action: "send", content: pdfDraft });
      expect(result.blockedReason).toBeUndefined();
      expect(result.fileOutputNotice).toEqual({
        providerLabel: "Claude Code CLI (local login)",
        message: expect.stringContaining("cannot create a PDF, document, or deck"),
        alternatives: [{ providerId: "openai", label: "OpenAI" }],
      });
    });

    it("keeps the notice out of the routing decision fingerprint", async () => {
      const host = createHost({
        runtime: { activeProviderId: "claude-code-cli", activeModel: "claude-sonnet-5-5", providers },
      });
      const withFile = await preflightChatRoute(host as never, "session-1", { action: "send", content: pdfDraft });
      expect(JSON.stringify(withFile.decision)).not.toContain("fileOutputNotice");
      expect(withFile.decision.fingerprint).toBe(
        createRoutingDecisionFingerprint({ ...withFile.decision, fingerprint: undefined } as never),
      );
    });

    it("stays quiet for tool-capable providers and for drafts that do not ask for a file", async () => {
      const cli = createHost({
        runtime: { activeProviderId: "claude-code-cli", activeModel: "claude-sonnet-5-5", providers },
      });
      const chatOnly = await preflightChatRoute(cli as never, "session-1", {
        action: "send",
        content: "What are the best languages for full stack web development?",
      });
      expect(chatOnly.fileOutputNotice).toBeUndefined();

      const openai = createHost({ runtime: { activeProviderId: "openai", activeModel: "gpt-5.4-mini", providers } });
      const toolCapable = await preflightChatRoute(openai as never, "session-1", { action: "send", content: pdfDraft });
      expect(toolCapable.fileOutputNotice).toBeUndefined();
    });

    /** The CLI provider with the capability LlmService projects for the tool-bridge flag. */
    function providersWithBridgeFlag(enabled: boolean) {
      const service = new LlmService(
        {
          activeProviderId: "claude-code-cli",
          activeModel: "claude-sonnet-5-5",
          providers: [
            {
              providerId: "claude-code-cli",
              label: "Claude Code CLI (local login)",
              baseUrl: "https://api.anthropic.com/v1",
              apiStyle: "claude-code-cli",
              defaultModel: "claude-sonnet-5-5",
            },
          ],
        },
        {},
        {
          secretStore: createNoopSecretStore(),
          enforceNetworkAllowlist: false,
          claudeCliToolBridgeEnabled: () => enabled,
        },
      );
      const cli = service.listProviders().find((item) => item.providerId === "claude-code-cli");
      const toolCalling = cli?.capabilities?.toolCalling === true;
      expect(toolCalling).toBe(enabled);
      return providers.map((provider) =>
        provider.providerId === "claude-code-cli" ? { ...provider, capabilities: { toolCalling } } : provider,
      );
    }

    it("flag on: no fileOutputNotice for claude-code-cli", async () => {
      const host = createHost({
        runtime: {
          activeProviderId: "claude-code-cli",
          activeModel: "claude-sonnet-5-5",
          providers: providersWithBridgeFlag(true),
        },
      });
      const result = await preflightChatRoute(host as never, "session-1", { action: "send", content: pdfDraft });
      expect(result.blockedReason).toBeUndefined();
      expect(result.effectiveProviderId).toBe("claude-code-cli");
      expect(result.fileOutputNotice).toBeUndefined();
    });

    it("flag off: #455 notice unchanged", async () => {
      const host = createHost({
        runtime: {
          activeProviderId: "claude-code-cli",
          activeModel: "claude-sonnet-5-5",
          providers: providersWithBridgeFlag(false),
        },
      });
      const result = await preflightChatRoute(host as never, "session-1", { action: "send", content: pdfDraft });
      expect(result.fileOutputNotice).toEqual({
        providerLabel: "Claude Code CLI (local login)",
        message:
          "Claude Code CLI (local login) cannot use GoatCitadel tools, so it cannot create a PDF, document, or deck. It will answer in chat instead. Choose a model from a provider that supports tools to get a file.",
        alternatives: [{ providerId: "openai", label: "OpenAI" }],
      });
    });
  });
});

describe("chat-route-resolution Claude Code CLI login readiness", () => {
  /** A Gateway that just restarted: the `claude auth status` probe has not run, so the
   * provider projects `claude_cli_not_probed` until `ensureProviderReadiness` runs it. */
  function coldCliHost(probe: { status: "ready" | "missing"; reasonCode: string }) {
    const base = createHost();
    let probed: typeof probe | undefined;
    const ensureProviderReadiness = vi.fn(async (providerId: string | undefined) => {
      if (providerId === "claude-code-cli") probed = probe;
    });
    const getRuntimeConfig = vi.fn(() => ({
      activeProviderId: "claude-code-cli",
      activeModel: "claude-sonnet-4-6",
      providers: [
        {
          providerId: "claude-code-cli",
          label: "Claude Code CLI (local login)",
          defaultModel: "claude-sonnet-4-6",
          baseUrl: "https://api.anthropic.com/v1",
          authMode: "claude-code-cli-login",
          authReadiness: { reasonCode: probed?.reasonCode ?? "claude_cli_not_probed" },
          hasApiKey: probed?.status === "ready",
        },
        {
          providerId: "openai",
          label: "OpenAI",
          defaultModel: "gpt-5.4-mini",
          hasApiKey: true,
          baseUrl: "https://api.openai.com/v1",
        },
      ],
    }));
    return { ...base, llmService: { ...base.llmService, getRuntimeConfig, ensureProviderReadiness } };
  }

  it("probes a cold-start signed-in CLI before judging the route, so it is not blocked", async () => {
    const host = coldCliHost({ status: "ready", reasonCode: "claude_cli_logged_in" });
    const result = await preflightChatRoute(host as never, "session-1", { action: "send" });
    expect(host.llmService.ensureProviderReadiness).toHaveBeenCalledWith("claude-code-cli");
    expect(host.llmService.ensureProviderReadiness.mock.contexts).toEqual([host.llmService]);
    expect(result).toMatchObject({
      effectiveProviderId: "claude-code-cli",
      effectiveModel: "claude-sonnet-4-6",
      runtimeClass: "cloud",
      blockedReason: undefined,
    });
  });

  it("tells a not-signed-in CLI to sign in with claude instead of adding an API key", async () => {
    const host = coldCliHost({ status: "missing", reasonCode: "claude_cli_logged_out" });
    const result = await preflightChatRoute(host as never, "session-1", { action: "send" });
    expect(result.blockedReason).toBe(describeClaudeCodeCliLoginGuidance("claude_cli_logged_out"));
    expect(result.blockedReason).toContain("sign in with /login");
    expect(result.blockedReason).not.toContain("API key");
  });

  it("does not probe the CLI for a route on another provider", async () => {
    const host = coldCliHost({ status: "ready", reasonCode: "claude_cli_logged_in" });
    const result = await preflightChatRoute(host as never, "session-1", { action: "send", providerId: "openai" });
    expect(host.llmService.ensureProviderReadiness).not.toHaveBeenCalled();
    expect(result).toMatchObject({ effectiveProviderId: "openai", blockedReason: undefined });
  });
});
