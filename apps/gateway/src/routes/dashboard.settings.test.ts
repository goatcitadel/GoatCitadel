import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { ConflictError, ValidationError } from "@goatcitadel/contracts";
import { dashboardRoutes } from "./dashboard.js";

describe("dashboard settings routes", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    if (!app) {
      return;
    }
    await app.close();
    app = null;
  });

  it("passes llama.cpp modelsRootPath through the settings patch schema", async () => {
    const updateSettings = vi.fn((input: Record<string, unknown>) => input);

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: {
        expectedRevision: 7,
        llamaCpp: {
          modelsRootPath: "C:\\Models\\",
          modelPath: "C:\\Models\\Gemma\\model.gguf",
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(updateSettings).toHaveBeenCalledWith({
      expectedRevision: 7,
      llamaCpp: {
        modelsRootPath: "C:\\Models\\",
        modelPath: "C:\\Models\\Gemma\\model.gguf",
      },
    });
  });

  it("routes an explicit compatible Settings save through one confirmed Change Plan", async () => {
    const updateSettings = vi.fn();
    const getSettings = vi.fn(() => ({ revision: 8, budgetMode: "balanced" }));
    const create = vi.fn(async (input: Record<string, unknown>) => ({
      planId: "plan-settings-budget",
      revision: 1,
      requiredAction: { kind: "confirmation", actionNonce: "nonce-settings-budget-1234" },
      ...input,
    }));
    const confirm = vi.fn(async () => ({
      planId: "plan-settings-budget",
      revision: 3,
      status: "completed",
      risk: "safe",
      summary: "Change runtime budget mode from saver to balanced.",
      result: { summary: "Runtime budget mode is now balanced." },
    }));

    app = Fastify();
    app.decorate("services", {
      settings: { getSettings, updateSettings },
      evolution: { isEnabled: vi.fn(async () => true), create, confirm },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, budgetMode: "balanced" },
    });

    expect(response.statusCode).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        request: { kind: "runtime_configuration", change: { operation: "budget_mode", mode: "balanced" } },
        expectedTargetRevision: 8,
      }),
    );
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "settings" }),
      "plan-settings-budget",
      1,
      "nonce-settings-budget-1234",
      // The Settings save is an operator save route, so it may ask for the opt-in approval skip (as the Capabilities
      // install does); the generic Change Plan confirmation never can.
      { operatorSettingsSave: true },
    );
    expect(updateSettings).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({
      revision: 8,
      changePlanReceipt: { planId: "plan-settings-budget", status: "completed", revision: 3 },
    });
  });

  it.each([true, false])(
    "routes the Claude Code CLI tool bridge flag (%s) through a confirmed Change Plan",
    async (enabled) => {
      const updateSettings = vi.fn();
      const getSettings = vi.fn(() => ({ revision: 9 }));
      const create = vi.fn(async (input: Record<string, unknown>) => ({
        planId: "plan-cli-bridge-flag",
        revision: 1,
        requiredAction: { kind: "confirmation", actionNonce: "nonce-cli-bridge-flag-1234" },
        ...input,
      }));
      const confirm = vi.fn(async () => ({
        planId: "plan-cli-bridge-flag",
        revision: 3,
        status: "completed",
        risk: "safe",
        summary: "Change a runtime feature flag.",
        result: { summary: "Runtime feature flag updated." },
      }));

      app = Fastify();
      app.decorate("services", {
        settings: { getSettings, updateSettings },
        evolution: { isEnabled: vi.fn(async () => true), create, confirm },
      } as never);
      await app.register(dashboardRoutes);

      const response = await app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { expectedRevision: 9, features: { claudeCliToolBridgeEnabled: enabled } },
      });

      expect(response.statusCode).toBe(200);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          request: {
            kind: "runtime_configuration",
            change: { operation: "feature_flag", flag: "claudeCliToolBridgeEnabled", enabled },
          },
          expectedTargetRevision: 9,
        }),
      );
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({ surface: "settings" }),
        "plan-cli-bridge-flag",
        1,
        "nonce-cli-bridge-flag-1234",
        { operatorSettingsSave: true },
      );
      expect(updateSettings).not.toHaveBeenCalled();
    },
  );

  it("routes a secret-free provider profile through the provider connection adapter", async () => {
    const updateSettings = vi.fn();
    const getSettings = vi.fn(() => ({ revision: 12, llm: { providers: [] } }));
    const create = vi.fn(async (input: Record<string, unknown>) => ({
      planId: "plan-provider-profile",
      revision: 1,
      requiredAction: { kind: "confirmation", actionNonce: "nonce-provider-profile-1234" },
      ...input,
    }));
    const confirm = vi.fn(async () => ({
      planId: "plan-provider-profile",
      revision: 3,
      status: "awaiting_input",
      risk: "safe",
      summary: "Provider profile saved.",
      requiredAction: { kind: "secure_input" },
    }));

    app = Fastify();
    app.decorate("services", {
      settings: { getSettings, updateSettings },
      evolution: { isEnabled: vi.fn(async () => true), create, confirm },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: {
        expectedRevision: 12,
        llm: {
          upsertProvider: {
            providerId: "compatible",
            label: "Compatible",
            baseUrl: "https://models.example.test/v1",
            apiStyle: "openai-responses",
            authMode: "api-key",
            defaultModel: "model-1",
            apiKeyEnv: "COMPATIBLE_API_KEY",
          },
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTargetRevision: 12,
        request: {
          kind: "provider_connection",
          providerId: "compatible",
          profile: expect.objectContaining({
            baseUrl: "https://models.example.test/v1",
            apiKeyEnv: "COMPATIBLE_API_KEY",
          }),
        },
      }),
    );
    expect(updateSettings).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({
      revision: 12,
      changePlanReceipt: { planId: "plan-provider-profile", status: "awaiting_input" },
    });
  });

  it("routes a typed Settings group through the runtime configuration adapter", async () => {
    const updateSettings = vi.fn();
    const getSettings = vi.fn(() => ({ revision: 21, memory: { enabled: true } }));
    const create = vi.fn(async (input: Record<string, unknown>) => ({
      planId: "plan-memory-settings",
      revision: 1,
      requiredAction: { kind: "confirmation", actionNonce: "nonce-memory-settings-1234" },
      ...input,
    }));
    const confirm = vi.fn(async () => ({
      planId: "plan-memory-settings",
      revision: 2,
      status: "awaiting_approval",
      risk: "caution",
      summary: "Apply reviewed memory settings.",
      requiredAction: { kind: "approval", approvalId: "approval-memory" },
    }));
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings, updateSettings },
      evolution: { isEnabled: vi.fn(async () => true), create, confirm },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 21, memory: { enabled: true, qmdMaxContextTokens: 8_192 } },
    });

    expect(response.statusCode).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          kind: "runtime_configuration",
          change: { operation: "memory_configuration", config: { enabled: true, qmdMaxContextTokens: 8_192 } },
        },
      }),
    );
    expect(updateSettings).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({
      changePlanReceipt: { planId: "plan-memory-settings", status: "awaiting_approval" },
    });
  });

  it.each([
    [
      { operatorWriteRootChange: { action: "add", path: "/srv/scratch", allowDelete: true } },
      { operation: "operator_write_root", action: "add", path: "/srv/scratch", allowDelete: true },
    ],
    [
      { globalToolAccessChange: { toolName: "fs.delete", posture: "available" } },
      { operation: "tool_global_access", toolName: "fs.delete", posture: "available" },
    ],
    [
      { outsideRootWriteMode: "approval_required" },
      { operation: "outside_root_write_policy", mode: "approval_required" },
    ],
    [
      { toolGroupChange: { groupId: "shell_and_code", enabled: false } },
      { operation: "tool_group_access", groupId: "shell_and_code", enabled: false },
    ],
    [
      { toolGroupChange: { groupId: "email_and_calendar", enabled: true } },
      { operation: "tool_group_access", groupId: "email_and_calendar", enabled: true },
    ],
  ])("routes write-access Settings save %o through one Change Plan", async (patch, change) => {
    const updateSettings = vi.fn();
    const create = vi.fn(async (input: Record<string, unknown>) => ({
      planId: "plan-write-access",
      revision: 1,
      requiredAction: { kind: "confirmation", actionNonce: "nonce-write-access-1234" },
      ...input,
    }));
    const confirm = vi.fn(async () => ({
      planId: "plan-write-access",
      revision: 2,
      status: "awaiting_approval",
      risk: "danger",
      summary: "Reviewed write-access change.",
      requiredAction: { kind: "approval", approvalId: "approval-write-access" },
    }));
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings: vi.fn(() => ({ revision: 21 })), updateSettings },
      evolution: { isEnabled: vi.fn(async () => true), create, confirm },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 21, ...patch },
    });

    expect(response.statusCode).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ request: { kind: "runtime_configuration", change } }),
    );
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("rejects malformed write-access Settings saves before the owner", async () => {
    const updateSettings = vi.fn();
    app = Fastify();
    app.decorate("services", {
      settings: { updateSettings },
      evolution: { isEnabled: vi.fn(async () => false) },
    } as never);
    await app.register(dashboardRoutes);

    for (const patch of [
      { operatorWriteRootChange: { action: "add" } },
      { operatorWriteRootChange: { action: "add", path: "/srv", preset: "os_temp" } },
      { operatorWriteRootChange: { action: "remove", path: "/srv", allowDelete: true } },
      { operatorWriteRootChange: { action: "add", path: "relative" } },
      { operatorWriteRootChange: { action: "add", path: "/srv", extra: 1 } },
      { globalToolAccessChange: { toolName: "shell.exec", posture: "available" } },
      { globalToolAccessChange: { toolName: "fs.write", posture: "available", scope: "agent" } },
      { toolGroupChange: { groupId: "core", enabled: false } },
      { toolGroupChange: { groupId: "nope", enabled: false } },
      { toolGroupChange: { groupId: "files" } },
      { toolGroupChange: { enabled: true } },
      { toolGroupChange: { groupId: "files", enabled: "off" } },
      { toolGroupChange: { groupId: "files", enabled: false, scope: "agent" } },
      { toolGroupChange: { groupId: ["files", "git"], enabled: false } },
    ]) {
      const response = await app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { expectedRevision: 7, ...patch },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(updateSettings).not.toHaveBeenCalled();

    const accepted = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 7, operatorWriteRootChange: { action: "remove", preset: "os_temp" } },
    });
    expect(accepted.statusCode).toBe(200);
    expect(updateSettings).toHaveBeenCalledWith({
      expectedRevision: 7,
      operatorWriteRootChange: { action: "remove", preset: "os_temp" },
    });
  });

  it("refuses Core or an unknown tool group with a plain message", async () => {
    const updateSettings = vi.fn();
    app = Fastify();
    app.decorate("services", {
      settings: { updateSettings },
      evolution: { isEnabled: vi.fn(async () => false) },
    } as never);
    await app.register(dashboardRoutes);

    for (const groupId of ["core", "nope", 7]) {
      const response = await app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { expectedRevision: 7, toolGroupChange: { groupId, enabled: false } },
      });
      expect(response.statusCode, String(groupId)).toBe(400);
      expect(response.json(), String(groupId)).toEqual({ error: "That tool group can't be switched off." });
    }
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("saves directly when Change Plans are off, for a tool group switch", async () => {
    const updateSettings = vi.fn((input: Record<string, unknown>) => ({ revision: 22, ...input }));
    const create = vi.fn();
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings: vi.fn(() => ({ revision: 21 })), updateSettings },
      evolution: { isEnabled: vi.fn(async () => false), create },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 21, toolGroupChange: { groupId: "git", enabled: false } },
    });

    expect(response.statusCode).toBe(200);
    expect(updateSettings).toHaveBeenCalledWith({
      expectedRevision: 21,
      toolGroupChange: { groupId: "git", enabled: false },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a memory embeddings save when Change Plans are off", async () => {
    const updateSettings = vi.fn();
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings: vi.fn(() => ({ revision: 21 })), updateSettings },
      evolution: { isEnabled: vi.fn(async () => false), create: vi.fn() },
    } as never);
    await app.register(dashboardRoutes);

    for (const embeddings of [
      {
        provider: "remote",
        url: "https://api.example.com/v1/embeddings",
        dimensions: 8,
        remoteOptIn: true,
      },
      { provider: "off" },
    ]) {
      const response = await app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { expectedRevision: 21, memory: { embeddings } },
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatch(/memory search embeddings through an enabled Settings Change Plan/u);
    }
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("refuses a group switch combined with another change while the Control Plane is enabled", async () => {
    const updateSettings = vi.fn();
    const create = vi.fn();
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings: vi.fn(() => ({ revision: 21 })), updateSettings },
      evolution: { isEnabled: vi.fn(async () => true), create },
    } as never);
    await app.register(dashboardRoutes);

    // One group per save (the schema takes a single group id), and one mutation per governed save.
    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: {
        expectedRevision: 21,
        toolGroupChange: { groupId: "git", enabled: false },
        globalToolAccessChange: { toolName: "fs.write", posture: "denied" },
      },
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(create).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("fails closed on path-bearing generic Settings saves while the Control Plane is enabled", async () => {
    const updateSettings = vi.fn();
    app = Fastify();
    app.decorate("services", {
      settings: { updateSettings },
      evolution: { isEnabled: vi.fn(async () => true) },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 7, llamaCpp: { modelPath: "C:\\Models\\private.gguf" } },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatch(/dedicated secure, OAuth, or native-path flow/iu);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("passes provider request transport overrides through the settings patch schema", async () => {
    const updateSettings = vi.fn((input: Record<string, unknown>) => input);

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: {
        expectedRevision: 7,
        llm: {
          upsertProvider: {
            providerId: "openai-compatible",
            baseUrl: "https://llm.example.test/v1",
            request: {
              headers: {
                "X-Trace": "1",
              },
              proxy: {
                url: "http://proxy.internal:8080",
              },
            },
          },
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(updateSettings).toHaveBeenCalledWith({
      expectedRevision: 7,
      llm: {
        upsertProvider: {
          providerId: "openai-compatible",
          baseUrl: "https://llm.example.test/v1",
          request: {
            headers: {
              "X-Trace": "1",
            },
            proxy: {
              url: "http://proxy.internal:8080",
            },
          },
        },
      },
    });
  });

  it("passes agentic kill-switch feature flags through the settings patch schema", async () => {
    const updateSettings = vi.fn((input: Record<string, unknown>) => input);

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: {
        expectedRevision: 7,
        features: {
          coworkRuntimeQualityV1Disabled: true,
          orchestrationFinalStreamingV1Disabled: true,
          autonomyV1Disabled: true,
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(updateSettings).toHaveBeenCalledWith({
      expectedRevision: 7,
      features: {
        coworkRuntimeQualityV1Disabled: true,
        orchestrationFinalStreamingV1Disabled: true,
        autonomyV1Disabled: true,
      },
    });
  });

  it("returns settings hardening errors for remote hardened approval bypass", async () => {
    const updateSettings = vi.fn(() => {
      throw new ValidationError({ message: "remote_hardened disables approval bypass." });
    });

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: {
        expectedRevision: 7,
        deploymentProfile: "remote_hardened",
        toolApprovalMode: "bypass",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "remote_hardened disables approval bypass.",
      code: "FIELD_INVALID",
    });
    expect(updateSettings).toHaveBeenCalledWith({
      expectedRevision: 7,
      deploymentProfile: "remote_hardened",
      toolApprovalMode: "bypass",
    });
  });

  it("returns a revision conflict without retrying a stale settings mutation", async () => {
    const updateSettings = vi.fn(() => {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "Settings changed after this client loaded them.",
        details: { expectedRevision: 4, currentRevision: 5 },
      });
    });

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 4, budgetMode: "saver" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "Settings changed after this client loaded them.",
      code: "STATE_CONFLICT",
      details: { expectedRevision: 4, currentRevision: 5 },
    });
    expect(updateSettings).toHaveBeenCalledOnce();
  });

  it.each([
    ["/api/v1/settings", "getSettings"],
    ["/api/v1/auth/settings", "getSettings"],
    ["/api/v1/auth/settings", "getAuthRuntimeSettings"],
  ] as const)("maps the %s config-generation read fence on %s to a retryable conflict", async (url, method) => {
    const fence = () => {
      throw new ConflictError({
        code: "STATE_CONFLICT",
        message: "Settings are temporarily unavailable while runtime owners reconcile a config generation.",
        details: { currentRevision: 3, transactionState: "committed" },
      });
    };
    const settings: Record<string, unknown> = {
      getSettings: vi.fn(() => ({ revision: 3 })),
      getAuthRuntimeSettings: vi.fn(() => ({})),
    };
    settings[method] = vi.fn(fence);

    app = Fastify();
    app.decorate("services", { settings } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({ method: "GET", url });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: "STATE_CONFLICT",
      error: "Settings are temporarily unavailable while runtime owners reconcile a config generation.",
      details: { currentRevision: 3, transactionState: "committed" },
    });
  });

  it("rejects dangerous settings payload keys before runtime mutation", async () => {
    const updateSettings = vi.fn((input: Record<string, unknown>) => input);

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      headers: { "content-type": "application/json" },
      payload: '{"features":{"prototype":{"polluted":true}}}',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Unsafe config key is not allowed: features.prototype" });
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("rejects dangerous auth settings payload keys before runtime mutation", async () => {
    const updateSettings = vi.fn((input: Record<string, unknown>) => input);

    app = Fastify();
    app.decorate("services", { settings: { updateSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/auth/settings",
      headers: { "content-type": "application/json" },
      payload: '{"prototype":{"mode":"none"}}',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Unsafe config key is not allowed: prototype" });
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("keeps Gateway auth credentials out of the plan and submits them only to the secure owner", async () => {
    const updateSettings = vi.fn();
    const getSettings = vi.fn(() => ({
      revision: 9,
      auth: { mode: "none", allowLoopbackBypass: true, tokenConfigured: false, basicConfigured: false },
    }));
    const create = vi.fn(async (input: Record<string, unknown>) => ({
      planId: "plan-auth-settings",
      revision: 1,
      status: "awaiting_input",
      risk: "caution",
      summary: "Change Gateway authentication",
      requiredAction: {
        kind: "secure_input",
        actionId: "secure-auth",
        actionNonce: "secure-auth-nonce-1234",
        targetId: "gateway-auth",
      },
      ...input,
    }));
    const submitGatewayAuthCredential = vi.fn(async () => ({
      planId: "plan-auth-settings",
      revision: 2,
      status: "awaiting_confirmation",
      risk: "caution",
      summary: "Change Gateway authentication",
      requiredAction: { kind: "confirmation", actionNonce: "confirm-auth-nonce-1234" },
    }));
    const confirm = vi.fn(async () => ({
      planId: "plan-auth-settings",
      revision: 3,
      status: "awaiting_approval",
      risk: "caution",
      summary: "Change Gateway authentication",
      requiredAction: { kind: "approval", approvalId: "approval-auth" },
    }));
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings, updateSettings },
      evolution: { isEnabled: vi.fn(async () => true), create, confirm },
      evolutionRuntimeConfiguration: { submitGatewayAuthCredential },
    } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/auth/settings",
      payload: { expectedRevision: 9, mode: "token", allowLoopbackBypass: false, token: "private-auth-token" },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(create.mock.calls)).not.toContain("private-auth-token");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          kind: "runtime_configuration",
          change: {
            operation: "gateway_auth_configuration",
            mode: "token",
            allowLoopbackBypass: false,
            replaceCredential: true,
          },
        },
      }),
    );
    expect(submitGatewayAuthCredential).toHaveBeenCalledWith(
      expect.objectContaining({ credential: "private-auth-token" }),
    );
    expect(updateSettings).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({
      changePlanReceipt: { status: "awaiting_approval", requiredAction: { approvalId: "approval-auth" } },
    });
  });

  it("projects executable settings and runtime diagnostics while preserving auth readiness metadata", async () => {
    const rawSettings = {
      revision: 11,
      deploymentProfile: "trusted_local",
      auth: {
        mode: "token",
        allowLoopbackBypass: false,
        tokenConfigured: true,
        basicConfigured: false,
        plan: {
          mode: "token",
          warnings: [],
          token: { configured: true, source: "env" },
          basicUsername: { configured: false, source: "none" },
          basicPassword: { configured: false, source: "none" },
        },
      },
      llm: {
        activeProviderId: "custom-provider",
        activeModel: "custom-model",
        providers: [
          {
            providerId: "custom-provider",
            label: "Custom Provider",
            baseUrl: "https://provider.example.test/token/settings-path?token=settings-query",
            apiStyle: "openai-chat-completions",
            defaultModel: "custom-model",
            hasApiKey: true,
            apiKeySource: "env",
          },
        ],
      },
      llamaCpp: {
        enabled: true,
        autoStart: true,
        baseUrl: "http://127.0.0.1:8080/v1",
        command: "llama-server",
        extraArgs: ["--api-key", "llama-inline-short", "--threads", "8"],
        status: {
          healthy: false,
          lastError: "Authorization: Bearer llama-status-short",
          launchCommandPreview: "llama-server --api-key llama-preview-short --threads 8",
        },
      },
      npu: {
        enabled: true,
        autoStart: false,
        sidecarUrl: "https://npu.example.test/access-token/npu-path?token=npu-query",
        status: {
          healthy: false,
          lastError: "NPU failed with Bearer npu-status-short",
        },
      },
      requestCount: 23,
    };
    const getSettings = vi.fn(() => rawSettings);

    app = Fastify();
    app.decorate("services", { settings: { getSettings } } as never);
    await app.register(dashboardRoutes);

    const response = await app.inject({ method: "GET", url: "/api/v1/settings" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      deploymentProfile: "trusted_local",
      auth: {
        mode: "token",
        tokenConfigured: true,
        basicConfigured: false,
        plan: {
          mode: "token",
          token: { configured: true, source: "env" },
          basicUsername: { configured: false, source: "none" },
          basicPassword: { configured: false, source: "none" },
        },
      },
      llm: {
        providers: [
          expect.objectContaining({
            providerId: "custom-provider",
            baseUrl: "https://provider.example.test/token/[REDACTED]?token=[REDACTED]",
            hasApiKey: true,
            apiKeySource: "env",
          }),
        ],
      },
      llamaCpp: {
        extraArgs: ["--api-key", "[REDACTED]", "--threads", "8"],
        status: {
          lastError: "Authorization: [REDACTED]",
          launchCommandPreview: "llama-server --api-key [REDACTED] --threads 8",
        },
      },
      npu: {
        sidecarUrl: "https://npu.example.test/access-token/[REDACTED]?token=[REDACTED]",
        status: { lastError: "NPU failed with Bearer [REDACTED]" },
      },
      requestCount: 23,
    });
    expect(rawSettings.llamaCpp.extraArgs[1]).toBe("llama-inline-short");
    expect(rawSettings.llamaCpp.status.launchCommandPreview).toContain("llama-preview-short");
    expect(rawSettings.auth.plan.token).toEqual({ configured: true, source: "env" });
  });

  it("accepts a GET-projected settings payload for the editable secret-bearing runtime fields", async () => {
    const rawSettings = {
      revision: 17,
      web: {
        firecrawl: {
          baseUrl: "https://firecrawl.example.test/token/firecrawl-secret?token=firecrawl-query",
        },
      },
      mesh: {
        staticPeers: ["https://peer.example.test/password/peer-secret?token=peer-query"],
      },
      npu: {
        sidecarUrl: "https://npu.example.test/access-token/npu-secret?token=npu-query",
      },
      llamaCpp: {
        baseUrl: "https://llama.example.test/access-token/llama-secret?token=llama-query",
        command: "llama-server --api-key command-secret",
        extraArgs: ["--api-key", "argument-secret"],
      },
    };
    const getSettings = vi.fn(() => rawSettings);
    const updateSettings = vi.fn(() => rawSettings);

    app = Fastify();
    app.decorate("services", { settings: { getSettings, updateSettings } } as never);
    await app.register(dashboardRoutes);

    const getResponse = await app.inject({ method: "GET", url: "/api/v1/settings" });
    const displayed = getResponse.json();
    const patch = {
      expectedRevision: displayed.revision,
      web: { firecrawl: { baseUrl: displayed.web.firecrawl.baseUrl, timeoutMs: 21_000 } },
      mesh: { staticPeers: displayed.mesh.staticPeers, mdns: false },
      npu: { sidecarUrl: displayed.npu.sidecarUrl, autoStart: true },
      llamaCpp: {
        baseUrl: displayed.llamaCpp.baseUrl,
        command: displayed.llamaCpp.command,
        extraArgs: displayed.llamaCpp.extraArgs,
        threads: 8,
      },
    };
    const patchResponse = await app.inject({ method: "PATCH", url: "/api/v1/settings", payload: patch });

    expect(getResponse.statusCode).toBe(200);
    expect(patchResponse.statusCode).toBe(200);
    expect(updateSettings).toHaveBeenCalledWith(patch);
    expect(JSON.stringify(patchResponse.json())).not.toContain("firecrawl-secret");
    expect(JSON.stringify(patchResponse.json())).not.toContain("peer-secret");
    expect(JSON.stringify(patchResponse.json())).not.toContain("npu-secret");
    expect(JSON.stringify(patchResponse.json())).not.toContain("llama-secret");
  });

  it("routes canonical personality catalog APIs to settings services", async () => {
    const catalog = {
      revision: "a".repeat(64),
      defaultPersonalityId: "operator",
      items: [
        {
          id: "operator",
          label: "Operator",
          category: "core",
          description: "Crisp mission-control style.",
          tone: "Composed",
          style: "Operational",
          systemOverlay: "Use crisp language.",
          soulFile: "docs/personalities/core/operator.md",
          safetyNotes: ["Tone only."],
          visibility: "builtin",
          builtin: true,
          editable: true,
          modified: false,
        },
      ],
    };
    const settings = {
      getPersonalityCatalog: vi.fn(() => catalog),
      createPersonality: vi.fn((input: Record<string, unknown>) => ({ ...catalog, created: input })),
      updatePersonality: vi.fn((id: string, input: Record<string, unknown>) => ({
        ...catalog,
        updated: { id, input },
      })),
      deletePersonality: vi.fn((id: string) => ({ ...catalog, deleted: id })),
      setDefaultPersonality: vi.fn((id: string) => ({ ...catalog, defaultPersonalityId: id })),
    };

    app = Fastify();
    app.decorate("services", { settings } as never);
    await app.register(dashboardRoutes);

    let response = await app.inject({ method: "GET", url: "/api/v1/personalities" });
    expect(response.statusCode).toBe(200);
    expect(settings.getPersonalityCatalog).toHaveBeenCalled();

    response = await app.inject({
      method: "POST",
      url: "/api/v1/personalities",
      payload: {
        expectedRevision: catalog.revision,
        id: "direct-custom",
        label: "Direct Custom",
        category: "execution",
        systemOverlay: "Be direct.",
        safetyNotes: ["Tone only."],
      },
    });
    expect(response.statusCode).toBe(201);
    expect(settings.createPersonality).toHaveBeenCalledWith({
      expectedRevision: catalog.revision,
      id: "direct-custom",
      label: "Direct Custom",
      category: "execution",
      systemOverlay: "Be direct.",
      safetyNotes: ["Tone only."],
    });

    response = await app.inject({
      method: "PATCH",
      url: "/api/v1/personalities/operator",
      payload: { expectedRevision: catalog.revision, label: "Operator Prime", style: "Compact" },
    });
    expect(response.statusCode).toBe(200);
    expect(settings.updatePersonality).toHaveBeenCalledWith("operator", {
      expectedRevision: catalog.revision,
      label: "Operator Prime",
      style: "Compact",
    });

    response = await app.inject({
      method: "PATCH",
      url: "/api/v1/personalities/default",
      payload: { expectedRevision: catalog.revision, personalityId: "none" },
    });
    expect(response.statusCode).toBe(200);
    expect(settings.setDefaultPersonality).toHaveBeenCalledWith("none", catalog.revision);

    response = await app.inject({
      method: "DELETE",
      url: "/api/v1/personalities/operator",
      payload: { expectedRevision: catalog.revision },
    });
    expect(response.statusCode).toBe(200);
    expect(settings.deletePersonality).toHaveBeenCalledWith("operator", catalog.revision);
  });
});

describe("dashboard settings public web address", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    await app?.close();
    app = null;
  });

  /** A settings owner that keeps the address a confirmed plan sets, the way the real one keeps what it applied. */
  async function buildApp(options: { evolutionEnabled?: boolean; publicWebAddress?: string } = {}) {
    const state: { revision: number; publicWebAddress?: string } = {
      revision: 8,
      ...(options.publicWebAddress ? { publicWebAddress: options.publicWebAddress } : {}),
    };
    const getSettings = vi.fn(() => ({ ...state }));
    const updateSettings = vi.fn(() => ({ ...state }));
    const create = vi.fn(async (input: Record<string, any>) => ({
      planId: "plan-public-web-address",
      revision: 1,
      requiredAction: { kind: "confirmation", actionNonce: "nonce-public-web-address-1" },
      ...input,
    }));
    const confirm = vi.fn(async () => {
      const config = (create.mock.calls[0]![0] as Record<string, any>).request.change.config;
      state.revision += 1;
      if (config.publicWebAddress === null) delete state.publicWebAddress;
      else state.publicWebAddress = config.publicWebAddress;
      return {
        planId: "plan-public-web-address",
        revision: 3,
        status: "completed",
        risk: "caution",
        summary: "Set GoatCitadel's public web address",
        result: { summary: "GoatCitadel's public web address is set." },
      };
    });
    app = Fastify();
    app.decorate("services", {
      settings: { getSettings, updateSettings },
      evolution: { isEnabled: vi.fn(async () => options.evolutionEnabled ?? true), create, confirm },
    } as never);
    await app.register(dashboardRoutes);
    return { app, create, confirm, updateSettings };
  }

  it("makes a plan with the address tidied, and the settings show it once the plan is applied", async () => {
    const { app: server, create, confirm, updateSettings } = await buildApp();

    const before = await server.inject({ method: "GET", url: "/api/v1/settings" });
    expect(before.json()).not.toHaveProperty("publicWebAddress");

    const response = await server.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, publicWebAddress: "https://Example.com/" },
    });

    expect(response.statusCode).toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          kind: "runtime_configuration",
          change: {
            operation: "public_web_address_configuration",
            config: { publicWebAddress: "https://example.com" },
          },
        },
        expectedTargetRevision: 8,
      }),
    );
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "settings" }),
      "plan-public-web-address",
      1,
      "nonce-public-web-address-1",
      { operatorSettingsSave: true },
    );
    expect(updateSettings).not.toHaveBeenCalled();
    expect(response.json()).toMatchObject({
      publicWebAddress: "https://example.com",
      changePlanReceipt: { planId: "plan-public-web-address", status: "completed", risk: "caution" },
    });

    const after = await server.inject({ method: "GET", url: "/api/v1/settings" });
    expect(after.json()).toMatchObject({ revision: 9, publicWebAddress: "https://example.com" });
  });

  it("clears the address with null, and the setting is absent afterwards", async () => {
    const { app: server, create } = await buildApp({ publicWebAddress: "https://example.com" });

    const response = await server.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, publicWebAddress: null },
    });

    expect(response.statusCode).toBe(200);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        request: {
          kind: "runtime_configuration",
          change: { operation: "public_web_address_configuration", config: { publicWebAddress: null } },
        },
      }),
    );
    expect(response.json()).not.toHaveProperty("publicWebAddress");
    const after = await server.inject({ method: "GET", url: "/api/v1/settings" });
    expect(after.json()).not.toHaveProperty("publicWebAddress");
  });

  it.each([
    ["http://example.com", "Use an https:// address. Meta and the other services send only to secure addresses."],
    ["example.com", "Enter a full address that starts with https://."],
    ["https://user:pw@example.com", "Leave the user name and password out of the address."],
    ["https://example.com/?a=1", "Leave out anything after ? or #."],
    ["https://192.168.1.5", "Use an address the internet can reach, not one on this computer or your home network."],
    ["https://" + "a".repeat(200) + ".com", "Use an address under 200 characters."],
  ])("answers %s with a 400 and its sentence, and makes no plan", async (publicWebAddress, sentence) => {
    const { app: server, create, confirm, updateSettings } = await buildApp();

    const response = await server.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, publicWebAddress },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: sentence, code: "FIELD_INVALID" });
    expect(create).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("does not repeat what was typed back in the answer", async () => {
    const { app: server } = await buildApp();

    const response = await server.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, publicWebAddress: "https://operator:hunter2@example.com" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("hunter2");
    expect(response.body).not.toContain("operator:");
  });

  it("refuses a value that is not a bounded string or null before it reaches the plan", async () => {
    const { app: server, create } = await buildApp();

    for (const publicWebAddress of [
      42,
      true,
      { address: "https://example.com" },
      "https://example.com/" + "a".repeat(400),
    ]) {
      const response = await server.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { expectedRevision: 8, publicWebAddress },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses the address saved together with another settings key", async () => {
    const { app: server, create, updateSettings } = await buildApp();

    const response = await server.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, publicWebAddress: "https://example.com", budgetMode: "saver" },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: "FIELD_INVALID" });
    expect(create).not.toHaveBeenCalled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("leaves a save without a plan to the settings owner, which checks and tidies the address itself", async () => {
    const { app: server, create, updateSettings } = await buildApp({ evolutionEnabled: false });

    const response = await server.inject({
      method: "PATCH",
      url: "/api/v1/settings",
      payload: { expectedRevision: 8, publicWebAddress: "https://Example.com/" },
    });

    expect(response.statusCode).toBe(200);
    expect(create).not.toHaveBeenCalled();
    expect(updateSettings).toHaveBeenCalledWith({ expectedRevision: 8, publicWebAddress: "https://Example.com/" });
  });
});
