import { describe, expect, it, vi } from "vitest";
import { findProviderTemplate, type ChangePlanRecord } from "@goatcitadel/contracts";
import { codexSignInProblem } from "./openai-codex-sign-in-problem.js";
import { ProviderConnectionChangePlanAdapter } from "./provider-connection-change-plan-adapter.js";

const context = {
  origin: { surface: "chat", workspaceId: "default", sessionId: "session-1", actorId: "operator-1" },
  actions: {
    confirmation: (input: Record<string, unknown>) => ({
      kind: "confirmation",
      actionId: "confirm-1",
      actionNonce: "nonce-confirm",
      purpose: "apply",
      ...input,
    }),
    secureInput: (input: Record<string, unknown>) => ({
      kind: "secure_input",
      actionId: "secure-1",
      actionNonce: "nonce-secure",
      ...input,
    }),
    oauth: (input: Record<string, unknown>) => ({
      kind: "oauth",
      actionId: "oauth-1",
      actionNonce: "nonce-oauth",
      ...input,
    }),
  },
} as any;

function runtimeSettings(authReadiness: "missing" | "ready" = "missing") {
  return {
    revision: 5,
    llm: {
      providers: [
        {
          providerId: "openai",
          label: "OpenAI",
          authMode: "api-key",
          authReadiness: { status: authReadiness },
        },
      ],
    },
  } as any;
}

function claudeCodeSettings(authReadiness: "missing" | "ready" = "missing") {
  return {
    revision: 5,
    llm: {
      providers: [
        {
          providerId: "claude-code",
          label: "Claude Code (Claude subscription)",
          authMode: "claude-code-oauth",
          authReadiness: { status: authReadiness },
        },
      ],
    },
  } as any;
}

describe("ProviderConnectionChangePlanAdapter", () => {
  it("uses a dedicated secure-input action and retains no credential material", async () => {
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => runtimeSettings()),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const prepared = await adapter.prepare(context, { kind: "provider_connection", providerId: "openai" });
    expect(prepared.status).toBe("awaiting_input");
    expect(prepared.requiredAction?.kind).toBe("secure_input");
    expect(JSON.stringify(prepared)).not.toMatch(/api.?key|credentialValue|password/iu);
    expect(prepared.requiredAction).toMatchObject({
      fields: [{ description: expect.stringContaining("OS keychain") }],
    });
    const envPrepared = await adapter.prepare(context, {
      kind: "provider_connection",
      providerId: "openai",
      credentialAction: "replace_api_key",
      credentialStorage: "env",
      credentialEnvVar: "VERIFICATION_API_KEY",
    });
    expect(envPrepared.requiredAction).toMatchObject({
      fields: [
        {
          description: expect.stringContaining(
            "plaintext in this installation's environment file (VERIFICATION_API_KEY)",
          ),
        },
      ],
    });
    expect(JSON.stringify(envPrepared.requiredAction)).not.toContain("OS keychain");
  });

  it("binds the secure owner receipt before presenting final confirmation", async () => {
    const hasTemporarySecret = vi.fn(async () => true);
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => runtimeSettings()),
      updateSettings: vi.fn(),
      hasTemporarySecret,
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const outcome = await adapter.resumeOwnerInput(
      context,
      {
        planId: "plan-1",
        request: { kind: "provider_connection", providerId: "openai" },
        target: { ownerId: "provider_connection", resourceId: "openai", expectedRevision: 5 },
      } as ChangePlanRecord,
      {
        actionId: "secure-1",
        actionKind: "secure_input",
        ownerId: "provider_temporary_secret",
        ownerResourceId: "openai",
        ownerRevision: 1,
        evidenceRefs: ["provider-probe:openai:ready"],
      },
    );
    expect(hasTemporarySecret).toHaveBeenCalledWith("plan-1", "openai");
    expect(outcome.status).toBe("awaiting_confirmation");
    expect(outcome.requiredAction?.kind).toBe("confirmation");
  });

  it("does not replay credential promotion during recovery", async () => {
    const promoteTemporarySecret = vi.fn();
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => runtimeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(),
      promoteTemporarySecret,
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(async () => ({ evidenceRefs: ["provider-catalog:openai:live"] })),
    });
    const outcome = await adapter.reconcile(context, {
      planId: "plan-1",
      request: { kind: "provider_connection", providerId: "openai" },
    } as ChangePlanRecord);
    expect(outcome.effectObserved).toBe(true);
    expect(promoteTemporarySecret).not.toHaveBeenCalled();
  });

  it("does not use the old credential's catalog as proof of an interrupted OAuth replacement", async () => {
    const verifyProvider = vi.fn(async () => ({ evidenceRefs: ["provider-catalog:openai-codex:live"] }));
    const discardTemporaryOAuthCredential = vi.fn();
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(),
      discardTemporarySecret: vi.fn(),
      discardTemporaryOAuthCredential,
      verifyProvider,
    });
    const plan = {
      planId: "plan-oauth",
      status: "applying",
      request: { kind: "provider_connection", providerId: "openai-codex", credentialAction: "replace_oauth" },
    } as ChangePlanRecord;
    await expect(adapter.reconcile(context, plan)).resolves.toMatchObject({
      status: "manual_required",
      effectObserved: false,
    });
    expect(verifyProvider).not.toHaveBeenCalled();
    expect(discardTemporaryOAuthCredential).not.toHaveBeenCalled();
    await expect(adapter.reconcile(context, { ...plan, status: "verifying" })).resolves.toMatchObject({
      status: "completed",
      effectObserved: true,
    });
  });

  it("confirms a new secret-free profile before asking the dedicated credential owner", async () => {
    let settings = { ...runtimeSettings(), llm: { providers: [] } } as any;
    const updateSettings = vi.fn(async () => {
      settings = {
        ...runtimeSettings(),
        revision: 6,
        llm: {
          providers: [
            {
              ...runtimeSettings().llm.providers[0],
              baseUrl: "https://api.openai.com/v1",
              apiStyle: "openai-responses",
              defaultModel: "gpt-5",
            },
          ],
        },
      };
      return settings;
    });
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => settings),
      updateSettings,
      getProviderConfig: () => undefined,
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const request = {
      kind: "provider_connection" as const,
      providerId: "openai",
      profile: {
        label: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiStyle: "openai-responses" as const,
        authMode: "api-key" as const,
        defaultModel: "gpt-5",
      },
    };
    const prepared = await adapter.prepare(context, request);
    expect(prepared.status).toBe("awaiting_confirmation");

    const outcome = await adapter.apply(context, {
      planId: "plan-profile",
      intentHash: "a".repeat(64),
      request,
      target: prepared.target,
    } as ChangePlanRecord);

    expect(updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 5,
        llm: { upsertProvider: expect.objectContaining({ providerId: "openai", authMode: "api-key" }) },
      }),
    );
    expect(outcome.status).toBe("awaiting_input");
    expect(outcome.requiredAction?.kind).toBe("secure_input");
  });

  it("requires dedicated secure input when replacing an already-ready API key", async () => {
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => runtimeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const prepared = await adapter.prepare(context, {
      kind: "provider_connection",
      providerId: "openai",
      credentialAction: "replace_api_key",
      credentialStorage: "keychain",
    });
    expect(prepared.status).toBe("awaiting_input");
    expect(prepared.requiredAction?.kind).toBe("secure_input");
  });

  it("removes only the exact approved API-key scope and verifies owner state", async () => {
    const removeProviderApiKey = vi.fn(async () => ({ revision: 6, evidenceRefs: ["secret-owner:6"] }));
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => runtimeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey,
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const request = {
      kind: "provider_connection" as const,
      providerId: "openai",
      credentialAction: "remove_api_key" as const,
      credentialDeleteScope: "all" as const,
    };
    const prepared = await adapter.prepare(context, request);
    expect(prepared.risk).toBe("caution");
    const applied = await adapter.apply(context, { request, target: prepared.target } as ChangePlanRecord);
    expect(removeProviderApiKey).toHaveBeenCalledWith("openai", 5, "all");
    expect(applied.status).toBe("verifying");
    await expect(adapter.verify(context, { request } as ChangePlanRecord)).resolves.toMatchObject({
      status: "completed",
    });
  });

  it("promotes a plan-bound OAuth credential only from the confirmed apply hook", async () => {
    const settings = {
      revision: 5,
      llm: {
        providers: [
          {
            providerId: "openai-codex",
            label: "OpenAI Codex",
            authMode: "codex-oauth",
            oauthStatus: { connected: false },
          },
        ],
      },
    } as any;
    const promoteTemporaryOAuthCredential = vi.fn(async () => ({
      revision: 5,
      evidenceRefs: ["oauth-owner:promoted"],
    }));
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => settings),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      hasTemporaryOAuthCredential: vi.fn(async () => true),
      promoteTemporarySecret: vi.fn(),
      promoteTemporaryOAuthCredential,
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      discardTemporaryOAuthCredential: vi.fn(),
      verifyProvider: vi.fn(async () => ({ evidenceRefs: ["provider:openai-codex:verified"] })),
    });
    const request = { kind: "provider_connection" as const, providerId: "openai-codex" };
    const prepared = await adapter.prepare(context, request);
    expect(prepared.requiredAction?.kind).toBe("oauth");
    const resumed = await adapter.resumeOwnerInput(
      context,
      {
        planId: "plan-oauth",
        request,
        target: prepared.target,
      } as ChangePlanRecord,
      {
        actionId: "oauth-1",
        actionKind: "oauth",
        ownerId: "provider_oauth",
        ownerResourceId: "openai-codex",
        evidenceRefs: ["oauth-exchange:verified"],
      },
    );
    expect(resumed.status).toBe("awaiting_confirmation");
    expect(promoteTemporaryOAuthCredential).not.toHaveBeenCalled();

    const applied = await adapter.apply(context, {
      planId: "plan-oauth",
      request,
      target: prepared.target,
    } as ChangePlanRecord);
    expect(promoteTemporaryOAuthCredential).toHaveBeenCalledWith("plan-oauth", "openai-codex", 5);
    expect(applied.status).toBe("verifying");
  });

  it("stages OAuth replacement without disturbing the active credential before confirmation", async () => {
    const settings = {
      revision: 5,
      llm: {
        providers: [
          {
            providerId: "openai-codex",
            label: "OpenAI Codex",
            authMode: "codex-oauth",
            oauthStatus: { connected: true },
          },
        ],
      },
    } as any;
    const promoteTemporaryOAuthCredential = vi.fn();
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => settings),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      hasTemporaryOAuthCredential: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      promoteTemporaryOAuthCredential,
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      discardTemporaryOAuthCredential: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const prepared = await adapter.prepare(context, {
      kind: "provider_connection",
      providerId: "openai-codex",
      credentialAction: "replace_oauth",
    });
    expect(prepared).toMatchObject({
      status: "awaiting_input",
      requiredAction: { kind: "oauth" },
    });
    expect(promoteTemporaryOAuthCredential).not.toHaveBeenCalled();
  });

  it("governs canonical OAuth disconnect as a caution plan", async () => {
    const settings = {
      revision: 5,
      llm: {
        providers: [
          {
            providerId: "openai-codex",
            label: "OpenAI Codex",
            authMode: "codex-oauth",
            oauthStatus: { connected: true },
          },
        ],
      },
    } as any;
    const removeProviderOAuthCredential = vi.fn(async () => ({
      revision: 5,
      evidenceRefs: ["oauth-owner:removed"],
    }));
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => settings),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      removeProviderOAuthCredential,
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      getProviderOAuthCredentialStatus: vi.fn(() => ({ connected: false })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const request = {
      kind: "provider_connection" as const,
      providerId: "openai-codex",
      credentialAction: "remove_oauth" as const,
    };
    const prepared = await adapter.prepare(context, request);
    expect(prepared).toMatchObject({ risk: "caution", status: "awaiting_confirmation" });
    const applied = await adapter.apply(context, { request, target: prepared.target } as ChangePlanRecord);
    expect(removeProviderOAuthCredential).toHaveBeenCalledWith("openai-codex", 5);
    expect(applied.status).toBe("verifying");
  });

  it("routes the claude-code pasted token through secure input instead of the codex OAuth lifecycle", async () => {
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => claudeCodeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const prepared = await adapter.prepare(context, {
      kind: "provider_connection",
      providerId: "claude-code",
      credentialAction: "replace_api_key",
      credentialStorage: "keychain",
    });
    expect(prepared.status).toBe("awaiting_input");
    expect(prepared.requiredAction?.kind).toBe("secure_input");
  });

  it("connects an unconfigured claude-code provider through secure input, not an OAuth action", async () => {
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => claudeCodeSettings("missing")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const prepared = await adapter.prepare(context, { kind: "provider_connection", providerId: "claude-code" });
    expect(prepared.status).toBe("awaiting_input");
    expect(prepared.requiredAction?.kind).toBe("secure_input");
    expect(prepared.requiredAction).toMatchObject({
      title: "Enter Claude Code (Claude subscription) token",
      fields: [
        {
          fieldId: "credential",
          label: "Claude Code (Claude subscription) token",
          description: expect.stringMatching(/claude setup-token[\s\S]*may reject it here[\s\S]*OS keychain/u),
        },
      ],
    });
  });

  it("promotes the claude-code token through the secret owner and verifies the live catalog", async () => {
    const promoteTemporarySecret = vi.fn(async () => ({ revision: 6, evidenceRefs: ["secret-owner:6"] }));
    const promoteTemporaryOAuthCredential = vi.fn();
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => claudeCodeSettings("missing")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => true),
      hasTemporaryOAuthCredential: vi.fn(async () => true),
      promoteTemporarySecret,
      promoteTemporaryOAuthCredential,
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      discardTemporaryOAuthCredential: vi.fn(),
      verifyProvider: vi.fn(async () => ({ evidenceRefs: ["provider-catalog:claude-code:live"] })),
    });
    const request = {
      kind: "provider_connection" as const,
      providerId: "claude-code",
      credentialAction: "replace_api_key" as const,
      credentialStorage: "keychain" as const,
    };
    const applied = await adapter.apply(context, {
      planId: "plan-claude",
      request,
      target: { ownerId: "provider_connection", resourceId: "claude-code", expectedRevision: 5 },
    } as ChangePlanRecord);
    expect(promoteTemporarySecret).toHaveBeenCalledWith("plan-claude", "claude-code", 5, "keychain", undefined);
    expect(promoteTemporaryOAuthCredential).not.toHaveBeenCalled();
    expect(applied.status).toBe("verifying");
  });

  it("removes the claude-code token through the API-key owner", async () => {
    const removeProviderApiKey = vi.fn(async () => ({ revision: 6, evidenceRefs: ["secret-owner:6"] }));
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => claudeCodeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey,
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const request = {
      kind: "provider_connection" as const,
      providerId: "claude-code",
      credentialAction: "remove_api_key" as const,
      credentialDeleteScope: "all" as const,
    };
    const prepared = await adapter.prepare(context, request);
    expect(prepared).toMatchObject({ risk: "caution", status: "awaiting_confirmation" });
    const applied = await adapter.apply(context, { request, target: prepared.target } as ChangePlanRecord);
    expect(removeProviderApiKey).toHaveBeenCalledWith("claude-code", 5, "all");
    expect(applied.status).toBe("verifying");
  });

  it("rejects OAuth-lifecycle actions for claude-code because its lifecycle is token-based", async () => {
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => claudeCodeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    await expect(
      adapter.prepare(context, {
        kind: "provider_connection",
        providerId: "claude-code",
        credentialAction: "replace_oauth",
      }),
    ).rejects.toThrow(/OAuth replacement requires an OAuth-backed provider/u);
    await expect(
      adapter.prepare(context, {
        kind: "provider_connection",
        providerId: "claude-code",
        credentialAction: "remove_oauth",
      }),
    ).rejects.toThrow(/OAuth removal requires an OAuth-backed provider/u);
  });

  it("rejects a staged claude-code OAuth plan at apply time before any owner side effect", async () => {
    const removeProviderOAuthCredential = vi.fn();
    const promoteTemporaryOAuthCredential = vi.fn();
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => claudeCodeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      hasTemporaryOAuthCredential: vi.fn(async () => true),
      promoteTemporarySecret: vi.fn(),
      promoteTemporaryOAuthCredential,
      removeProviderApiKey: vi.fn(),
      removeProviderOAuthCredential,
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: true, source: "keychain" })),
      discardTemporarySecret: vi.fn(),
      discardTemporaryOAuthCredential: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const target = { ownerId: "provider_connection", resourceId: "claude-code", expectedRevision: 5 };
    await expect(
      adapter.apply(context, {
        planId: "plan-stale-remove",
        request: { kind: "provider_connection", providerId: "claude-code", credentialAction: "remove_oauth" },
        target,
      } as ChangePlanRecord),
    ).rejects.toThrow(/OAuth removal requires an OAuth-backed provider/u);
    expect(removeProviderOAuthCredential).not.toHaveBeenCalled();
    await expect(
      adapter.apply(context, {
        planId: "plan-stale-replace",
        request: { kind: "provider_connection", providerId: "claude-code", credentialAction: "replace_oauth" },
        target,
      } as ChangePlanRecord),
    ).rejects.toThrow(/OAuth replacement requires an OAuth-backed provider/u);
    expect(promoteTemporaryOAuthCredential).not.toHaveBeenCalled();
  });

  it("still forces the dedicated OAuth lifecycle for codex API-key actions", async () => {
    const settings = {
      revision: 5,
      llm: {
        providers: [
          {
            providerId: "openai-codex",
            label: "OpenAI Codex",
            authMode: "codex-oauth",
            oauthStatus: { connected: true },
          },
        ],
      },
    } as any;
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => settings),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    await expect(
      adapter.prepare(context, {
        kind: "provider_connection",
        providerId: "openai-codex",
        credentialAction: "replace_api_key",
      }),
    ).rejects.toThrow(/dedicated OAuth lifecycle/u);
  });

  it.each([
    { connected: true },
    { connected: false, problem: codexSignInProblem("unreadable") },
    { connected: false, problem: codexSignInProblem("unusable") },
  ])("fails closed when OAuth removal cannot be proven from the OAuth owner: %j", async (status) => {
    const adapter = new ProviderConnectionChangePlanAdapter({
      getSettings: vi.fn(async () => runtimeSettings("ready")),
      updateSettings: vi.fn(),
      hasTemporarySecret: vi.fn(async () => false),
      promoteTemporarySecret: vi.fn(),
      removeProviderApiKey: vi.fn(),
      getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
      getProviderOAuthCredentialStatus: vi.fn(() => status),
      discardTemporarySecret: vi.fn(),
      verifyProvider: vi.fn(),
    });
    const plan = {
      request: {
        kind: "provider_connection",
        providerId: "openai-codex",
        credentialAction: "remove_oauth",
      },
    } as ChangePlanRecord;
    await expect(adapter.verify(context, plan)).resolves.toMatchObject({
      status: "manual_required",
      result: { failureCode: "provider_oauth_removal_failed" },
    });
    await expect(adapter.reconcile(context, plan)).resolves.toMatchObject({
      effectObserved: false,
      status: "manual_required",
    });
  });

  describe("local Claude Code CLI login", () => {
    const cliTemplate = findProviderTemplate("claude-code-cli")!;
    const cliSettings = (status: string, reasonCode?: string) =>
      ({
        revision: 5,
        llm: {
          providers: [
            {
              providerId: "claude-code-cli",
              label: cliTemplate.label,
              baseUrl: cliTemplate.baseUrl,
              defaultModel: cliTemplate.defaultModel,
              apiStyle: "claude-code-cli",
              authMode: "claude-code-cli-login",
              authReadiness: { status, ...(reasonCode ? { reasonCode } : {}) },
            },
          ],
        },
      }) as any;
    const cliAdapter = (
      status: string,
      refreshed: { status: string; reasonCode?: string } | undefined,
      overrides: Record<string, unknown> = {},
    ) =>
      new ProviderConnectionChangePlanAdapter({
        getSettings: vi.fn(async () => cliSettings(refreshed?.status ?? status, refreshed?.reasonCode)),
        updateSettings: vi.fn(),
        hasTemporarySecret: vi.fn(async () => false),
        promoteTemporarySecret: vi.fn(),
        removeProviderApiKey: vi.fn(),
        getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
        discardTemporarySecret: vi.fn(),
        verifyProvider: vi.fn(async () => ({ evidenceRefs: ["provider-catalog:claude-code-cli:live"] })),
        ...(refreshed
          ? {
              refreshLocalLoginReadiness: vi.fn(async () => ({ source: "metadata", liveVerified: true, ...refreshed })),
            }
          : {}),
        ...overrides,
      } as any);
    const plan = {
      planId: "plan-cli",
      request: { kind: "provider_connection" as const, providerId: "claude-code-cli" },
      target: { ownerId: "provider_connection", resourceId: "claude-code-cli", expectedRevision: 5 },
    } as ChangePlanRecord;

    it("asks to check the login instead of collecting a credential", async () => {
      const prepared = await cliAdapter("missing", undefined).prepare(context, {
        kind: "provider_connection",
        providerId: "claude-code-cli",
      });
      expect(prepared.status).toBe("awaiting_confirmation");
      expect(prepared.title).toBe("Check Claude Code CLI (local login) login");
      expect(prepared.requiredAction).toMatchObject({
        kind: "confirmation",
        confirmationText: expect.stringContaining("claude auth status"),
      });
      expect(JSON.stringify(prepared)).not.toMatch(/secure_input|credential"/u);
    });

    it("refuses credential actions because the login lives in the claude CLI", async () => {
      await expect(
        cliAdapter("ready", undefined).prepare(context, {
          kind: "provider_connection",
          providerId: "claude-code-cli",
          credentialAction: "replace_api_key",
        }),
      ).rejects.toThrow(/stores no credential/u);
    });

    it("stops with plain guidance when the re-checked login is signed out", async () => {
      const verifyProvider = vi.fn();
      const outcome = await cliAdapter(
        "missing",
        { status: "missing", reasonCode: "claude_cli_logged_out" },
        {
          verifyProvider,
        },
      ).apply(context, plan);
      expect(outcome.status).toBe("manual_required");
      expect(outcome.result?.summary).toContain("sign in with /login");
      expect(outcome.result?.failureCode).toBe("provider_local_login_not_ready");
      expect(verifyProvider).not.toHaveBeenCalled();
    });

    it("runs provider verification once the re-checked login is ready", async () => {
      const verifyProvider = vi.fn(async () => ({ evidenceRefs: ["provider-catalog:claude-code-cli:live"] }));
      const refreshLocalLoginReadiness = vi.fn(async () => ({
        status: "ready" as const,
        source: "metadata" as const,
        liveVerified: true,
        reasonCode: "claude_cli_logged_in",
      }));
      const outcome = await cliAdapter(
        "missing",
        { status: "ready", reasonCode: "claude_cli_logged_in" },
        {
          verifyProvider,
          refreshLocalLoginReadiness,
        },
      ).apply(context, plan);
      expect(refreshLocalLoginReadiness).toHaveBeenCalledWith("claude-code-cli");
      expect(verifyProvider).toHaveBeenCalledWith("claude-code-cli");
      expect(outcome).toMatchObject({
        status: "verifying",
        evidenceRefs: [
          "provider:claude-code-cli:local_login:claude_cli_logged_in",
          "provider-catalog:claude-code-cli:live",
        ],
      });
    });

    it("fails closed when no local login readiness owner is wired", async () => {
      await expect(cliAdapter("ready", undefined).apply(context, plan)).rejects.toThrow(
        /readiness owner is unavailable/u,
      );
    });

    it("adds a missing CLI provider from its profile, then checks the login", async () => {
      const added = cliSettings("missing", "claude_cli_logged_out");
      added.revision = 6;
      const getSettings = vi
        .fn()
        .mockResolvedValueOnce({ revision: 5, llm: { providers: [] } })
        .mockResolvedValue(added);
      const updateSettings = vi.fn(async () => added);
      const verifyProvider = vi.fn();
      const adapter = new ProviderConnectionChangePlanAdapter({
        getSettings,
        updateSettings,
        hasTemporarySecret: vi.fn(async () => false),
        promoteTemporarySecret: vi.fn(),
        removeProviderApiKey: vi.fn(),
        getProviderApiKeyStatus: vi.fn(() => ({ hasSecret: false, source: "none" })),
        discardTemporarySecret: vi.fn(),
        verifyProvider,
        refreshLocalLoginReadiness: vi.fn(async () => ({
          status: "missing" as const,
          source: "metadata" as const,
          liveVerified: true,
          reasonCode: "claude_cli_logged_out",
        })),
      } as any);
      const request = {
        kind: "provider_connection" as const,
        providerId: "claude-code-cli",
        // The same secret-free profile the guided setup sends from the template.
        profile: {
          label: cliTemplate.label,
          baseUrl: cliTemplate.baseUrl,
          apiStyle: "claude-code-cli" as const,
          authMode: "claude-code-cli-login" as const,
          defaultModel: cliTemplate.defaultModel,
        },
      };
      const outcome = await adapter.apply(context, {
        planId: "plan-add-cli",
        request,
        target: { ownerId: "provider_connection", resourceId: "claude-code-cli", expectedRevision: 5 },
      } as ChangePlanRecord);
      expect(updateSettings).toHaveBeenCalledWith({
        expectedRevision: 5,
        llm: {
          upsertProvider: expect.objectContaining({ providerId: "claude-code-cli", apiStyle: "claude-code-cli" }),
        },
      });
      expect(outcome.status).toBe("manual_required");
      expect(outcome.result?.summary).toContain("sign in with /login");
      expect(verifyProvider).not.toHaveBeenCalled();
    });
  });
});
