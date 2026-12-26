import { describe, expect, it, vi } from "vitest";
import { DailySpendingLimit, DailySpendingLimitError } from "./daily-spending-limit.js";
import type { RuntimeSettings } from "./gateway/runtime-settings.js";

const mocks = vi.hoisted(() => ({
  createCostsRoutePort: vi.fn((deps: any) => ({ storage: deps.storage })),
  getAuthRuntimeSettings: vi.fn((deps: unknown) => ({ method: "getAuthRuntimeSettings", deps })),
  updateSettings: vi.fn((deps: unknown, input: unknown) => ({ method: "updateSettings", deps, input })),
  createSettingsRuntimeDependenciesForGateway: vi.fn((gateway: any) => ({ settingsGateway: gateway })),
  createWorkspacesRoutePortForGateway: vi.fn((gateway: any) => ({
    createWorkspace: (input: unknown) => ({ method: "createWorkspace", gateway, input }),
  })),
  pickConnectorDiagnosticAction: vi.fn((checks: unknown) => ({ method: "pickConnectorDiagnosticAction", checks })),
  recordConnectorHealthRun: vi.fn((deps: unknown, report: unknown) => ({
    method: "recordConnectorHealthRun",
    deps,
    report,
  })),
  completeMcpOAuth: vi.fn(async (deps: any, serverId: string, code: string, state?: string) => {
    const expected = (await deps.readMcpAuthState())[serverId];
    const server = await deps.requireMcpServer(serverId);
    await deps.writeMcpAuthState({ server, expected, next: { code, state } });
    return {
      method: "completeMcpOAuth",
      deps,
      serverId,
      code,
      state,
    };
  }),
  connectMcpServer: vi.fn(async (deps: any, serverId: string) => {
    const server = await deps.requireMcpServer(serverId);
    await deps.patchMcpServerState(serverId, { status: "connected" });
    await deps.resolveConnectedMcpTools(server, await deps.readMcpTools());
    deps.publishRealtime("mcp.connected", "mcp", { serverId });
    return { method: "connectMcpServer", deps, serverId };
  }),
  createMcpServer: vi.fn(async (deps: any, input: unknown) => {
    const previous = await deps.readMcpServers();
    await deps.writeMcpServers([...previous, input], previous);
    return { method: "createMcpServer", deps, input };
  }),
  deleteMcpServer: vi.fn(async (deps: unknown, serverId: string) => ({ method: "deleteMcpServer", deps, serverId })),
  disconnectMcpServer: vi.fn(async (deps: any, serverId: string) => {
    await deps.writeMcpTools(
      (await deps.readMcpTools()).filter((tool: { serverId?: string }) => tool.serverId !== serverId),
    );
    return {
      method: "disconnectMcpServer",
      deps,
      serverId,
    };
  }),
  startMcpOAuth: vi.fn(async (deps: unknown, serverId: string) => ({ method: "startMcpOAuth", deps, serverId })),
  updateMcpServer: vi.fn(async (deps: unknown, serverId: string, input: unknown) => ({
    method: "updateMcpServer",
    deps,
    serverId,
    input,
  })),
  updateMcpServerPolicy: vi.fn(async (deps: unknown, serverId: string, policy: unknown) => ({
    method: "updateMcpServerPolicy",
    deps,
    serverId,
    policy,
  })),
  listMcpTemplateDiscovery: vi.fn((deps: any) => {
    deps.requireFeatureEnabled("connectorDiagnosticsV1Enabled");
    deps.listMcpTemplates();
    deps.pickConnectorDiagnosticAction([{ status: "ok" }]);
    return { method: "listMcpTemplateDiscovery", deps };
  }),
  runMcpServerHealthCheck: vi.fn((deps: any, serverId: string) => {
    deps.requireMcpServer(serverId);
    deps.recordConnectorHealthRun({ serverId });
    return {
      method: "runMcpServerHealthCheck",
      deps,
      serverId,
    };
  }),
  KnowledgeFacadeService: vi.fn().mockImplementation(function (deps: any) {
    return {
      deps,
      knowledgeDocsIngest: (input: unknown) =>
        deps.invokeAndUnwrap({ toolName: "knowledge.docs.ingest", input }, "knowledge"),
    };
  }),
  SkillEvaluationService: vi.fn().mockImplementation(function (deps: any) {
    return {
      createSkillEvaluationProposal: (runId: string) => deps.createCapabilityProposal({ runId }),
      getSkillEvaluationRun: (runId: string) => ({ runId, storage: deps.storage }),
      listSkillEvaluationRuns: async (skillId: string) => [
        { skillId, skills: [await deps.resolveSkillForEvaluation(skillId)] },
      ],
      previewSkillEvaluation: (skillId: string, input: unknown) => ({ skillId, input, preview: true }),
      runSkillEvaluation: (skillId: string, input: unknown) => {
        deps.recordSkillEvaluationSignal({ skillId, input });
        return { skillId, input, run: true };
      },
    };
  }),
}));

vi.mock("./costs-route-service.js", () => ({ createCostsRoutePort: mocks.createCostsRoutePort }));
vi.mock("./settings-auth-service.js", () => ({
  getAuthRuntimeSettings: mocks.getAuthRuntimeSettings,
  updateSettings: mocks.updateSettings,
}));
vi.mock("./gateway-route-composition-shared.js", () => ({
  DEFAULT_WORKSPACE_ID: "default",
  createSettingsRuntimeDependenciesForGateway: mocks.createSettingsRuntimeDependenciesForGateway,
  createWorkspacesRoutePortForGateway: mocks.createWorkspacesRoutePortForGateway,
  getLlmConfigForGateway: (gateway: any) =>
    gateway.llmService.getRuntimeConfig({ includeKeychainForActiveProvider: true, useCache: true }),
}));
vi.mock("./connector-diagnostics-helpers.js", () => ({
  pickConnectorDiagnosticAction: mocks.pickConnectorDiagnosticAction,
  recordConnectorHealthRun: mocks.recordConnectorHealthRun,
}));
vi.mock("./mcp-server-admin-service.js", () => ({
  completeMcpOAuth: mocks.completeMcpOAuth,
  connectMcpServer: mocks.connectMcpServer,
  createMcpServer: mocks.createMcpServer,
  deleteMcpServer: mocks.deleteMcpServer,
  disconnectMcpServer: mocks.disconnectMcpServer,
  startMcpOAuth: mocks.startMcpOAuth,
  updateMcpServer: mocks.updateMcpServer,
  updateMcpServerPolicy: mocks.updateMcpServerPolicy,
}));
vi.mock("./mcp-diagnostics-service.js", () => ({
  listMcpTemplateDiscovery: mocks.listMcpTemplateDiscovery,
  runMcpServerHealthCheck: mocks.runMcpServerHealthCheck,
}));
vi.mock("./memory-facade-service.js", () => ({ KnowledgeFacadeService: mocks.KnowledgeFacadeService }));
vi.mock("./skill-evaluation-service.js", () => ({ SkillEvaluationService: mocks.SkillEvaluationService }));

import { composeMemoryKnowledgeRouteDependencies } from "./gateway-route-composition-memory.js";
import { composeSystemRouteDependencies } from "./gateway-route-composition-system.js";
import { composeToolsMcpRouteDependencies } from "./gateway-route-composition-tools.js";
import { knowledgeRouteMethods } from "./knowledge-route-service.js";

function fn<TArgs extends unknown[] = unknown[], TResult = unknown>(impl: (...args: TArgs) => TResult) {
  return vi.fn(impl);
}

function createGateway(imageSpendUsd = 0) {
  return {
    config: {
      rootDir: "F:/code/personal-ai",
      assistant: { deploymentProfile: "local_dev", workspaceDir: "workspace", budgets: { dailyUsdHardCap: 5 } },
    },
    storage: {
      approvalInbox: { list: fn(() => []) },
      audit: { append: fn(async () => undefined) },
      costLedger: {
        summary: fn(async () => [{ costUsd: imageSpendUsd }]),
        countUnpricedMeteredCalls: fn(async () => 0),
      },
      chatSessionMeta: {
        get: fn((sessionId: string) =>
          sessionId === "missing" ? undefined : { sessionId, workspaceId: "workspace-a" },
        ),
      },
      db: createDatabaseStub(),
      gatewaySql: { prepare: fn(() => ({ run: fn(() => undefined) })) },
    },
    approvalRuntime: {
      createToolGrant: fn((input: unknown) => ({ input, grantId: "grant-1" })),
      listToolGrants: fn((scope: string, scopeRef: string, limit?: number) => [{ scope, scopeRef, limit }]),
      revokeToolGrant: fn((grantId: string, revokedBy: string) => ({ grantId, revoked: true, revokedBy })),
    },
    assemblyService: {
      createRun: fn((input: unknown) => ({ input, runId: "assembly-1" })),
      getRunDetail: fn((runId: string) => ({ runId })),
      listReputations: fn((limit?: number) => [{ limit }]),
      listRuns: fn((limit?: number) => [{ limit, runId: "assembly-1" }]),
    },
    autonomyControlService: {
      getStatus: fn((recentLimit?: number) => ({ revision: 8, recentLimit })),
      revertAutonomousChangesSince: fn((sinceIso: string, opts?: unknown) => ({ sinceIso, opts })),
      setKillSwitch: fn(async (disabled: boolean, expectedRevision: number) => ({
        revision: expectedRevision + 1,
        killSwitchEngaged: disabled,
      })),
    },
    capabilitySystemService: {
      createProposal: fn((input: unknown) => ({ input, proposalId: "proposal-1" })),
      listCatalog: fn((scope?: string) => [{ scope }]),
      listProposals: fn((limit?: number) => [{ limit }]),
    },
    evidenceEnvelopeService: { listEnvelopes: fn((input: unknown) => ({ input, items: [] })) },
    improvementService: {
      recordSkillEvaluationSignal: fn((input: unknown) => ({ input })),
    },
    llmService: {
      clearInlineProviderApiKey: fn((providerId: string) => ({ providerId })),
      deleteOpenAICodexOAuthCredential: fn(() => ({ deleted: true })),
      exportConfigFile: fn(() => ({ providers: [{ providerId: "openai" }] })),
      generateImage: fn(async (input: unknown, _attribution?: unknown) => ({ input, imageId: "image-1" })),
      getOpenAICodexOAuthStatus: fn(() => ({ connected: true })),
      getProviderSecretStatus: fn((providerId: string) => ({
        providerId,
        hasApiKey: true,
        apiKeySource: "env",
      })),
      getRuntimeConfig: fn((options: unknown) => ({ activeProviderId: "openai", options })),
      withPublicCodexStatusSnapshot: fn(async (read: () => unknown) => read()),
      listModelsWithSource: fn((providerId?: string) => [{ providerId, model: "gpt" }]),
      listProviders: fn(() => [{ providerId: "openai" }]),
      pollOpenAICodexOAuthDeviceFlow: fn((flowId: string) => ({ flowId, status: "pending" })),
      previewModels: fn((input: unknown) => ({ input, models: [] })),
      startOpenAICodexOAuthDeviceFlow: fn(() => ({ flowId: "flow-1" })),
      updateRuntimeConfig: fn((input: unknown) => ({ input, updated: true })),
    },
    mediaVoiceService: { status: fn(() => "ready") },
    memoryLifecycleService: { status: fn(() => "memory") },
    personalityCatalogService: {
      createPersonality: fn((input: unknown) => ({ input })),
      deletePersonality: fn((id: string) => ({ id, deleted: true })),
      getCatalog: fn(() => [{ id: "default" }]),
      setDefaultPersonality: fn((id: string) => ({ id })),
      updatePersonality: fn((id: string, input: unknown) => ({ id, input })),
    },
    policyEngine: {
      evaluateAccess: fn((input: unknown) => ({ input, allowed: true })),
      listCatalog: fn(() => [{ name: "browser.search" }]),
    },
    taskLifecycleService: { list: fn(() => []) },
    invokeMcpTool: fn((input: unknown) => ({ input, mcp: true })),
    toolInvocationCoordinator: {
      invokeMcpTool: fn((input: unknown) => ({ input, mcp: true })),
    },
    bulkSetSkillState: fn(
      (skillIds: string[], state: string, note: string | undefined, expectedRevisionsBySkillId: unknown) => [
        { skillIds, state, note, expectedRevisionsBySkillId },
      ],
    ),
    createChatCompletion: fn((request: unknown, _attribution?: unknown) => ({ request, id: "completion-1" })),
    evaluateToolAccess: fn((input: unknown) => ({ input, allowed: true })),
    getSkillActivationPolicy: fn(() => ({ defaultState: "enabled" })),
    installSkillImport: fn((input: unknown) => ({ input, installed: true })),
    invokeAndUnwrap: fn((request: unknown, realtimeType?: string) => ({ request, realtimeType })),
    invokeTool: fn((input: unknown) => ({ input, tool: true })),
    isFeatureEnabled: fn((flag: string) => flag === "computerUseGuardrailsV1Enabled"),
    listMcpServers: fn(async () => [{ serverId: "server-1" }]),
    listMcpTemplates: fn(async () => [{ templateId: "template-1" }]),
    listMcpTools: fn(async (serverId: string) => [{ serverId, toolName: "tool-1" }]),
    listSkillImportHistory: fn((limit?: number) => [{ limit }]),
    listSkillSources: fn((query?: string, limit?: number) => ({ query, limit, items: [] })),
    listSkills: fn(() => [{ skillId: "skill-1" }]),
    lookupSkillSources: fn((queryOrUrl: string, limit?: number) => ({ queryOrUrl, limit, items: [] })),
    patchMcpServerState: fn(async (serverId: string, patch: unknown) => ({ serverId, patch })),
    persistLlmConfig: fn(() => undefined),
    deleteProviderSecret: fn(async (input: unknown) => ({ method: "deleteProviderSecret", input })),
    saveProviderSecret: fn(async (input: unknown) => ({ method: "saveProviderSecret", input })),
    settingsRuntime: {
      getSettings: fn(async () => ({ revision: 8 }) as RuntimeSettings),
      updateSettings: fn(async (input: any) =>
        input.llm ? { revision: 9, llm: { input: input.llm, updated: true } } : { method: "updateSettings", input },
      ),
    },
    readSettingsRevision: fn(() => 8),
    publishRealtime: fn((eventType: string, source: string, payload?: unknown) => ({ eventType, source, payload })),
    readMcpAuthState: fn(async () => ({ "server-1": { state: "connected" } })),
    readMcpServers: fn(async () => [{ serverId: "server-1" }]),
    readMcpTools: fn(async () => [{ serverId: "server-1", toolName: "tool-1" }]),
    recordDevDiagnostic: fn((input: unknown) => ({ input })),
    reloadSkills: fn(() => [{ skillId: "skill-1", reloaded: true }]),
    requireFeatureEnabled: fn((flag: string) => ({ flag })),
    requireMcpServer: fn(async (serverId: string) => ({ serverId })),
    resolveConnectedMcpTools: fn(async (server: unknown, existing: unknown) => ({ server, existing })),
    resolveSkillActivation: fn((input: unknown) => ({ input, resolved: true })),
    setSkillState: fn((skillId: string, state: string, note: string | undefined, expectedRevision: number) => ({
      skillId,
      state,
      note,
      expectedRevision,
    })),
    updateSkillActivationPolicy: fn((input: unknown, expectedRevision: number) => ({
      input,
      expectedRevision,
      updated: true,
    })),
    validateSkillImport: fn((input: unknown) => ({ input, valid: true })),
    listCuratorStatus: fn(() => ({ generatedAt: "2026-05-16T00:00:00Z", cycleDays: 7, items: [] })),
    archiveCuratorSkill: fn((input: unknown) => ({ input, archived: true })),
    pruneCuratorSkill: fn((input: unknown) => ({ input, pruned: true })),
    listCuratorArchived: fn(() => ({ generatedAt: "2026-05-16T00:00:00Z", items: [] })),
    runCurator: fn(async (input: unknown) => ({ input, runId: "curator-run-1" })),
    writeMcpAuthState: fn(async (state: unknown) => ({ state })),
    writeMcpServers: fn(async (servers: unknown) => ({ servers })),
    writeMcpTools: fn(async (tools: unknown) => ({ tools })),
  };
}

function createDatabaseStub() {
  return {
    exec: fn(() => undefined),
    prepare: fn(() => ({
      all: fn(() => []),
      get: fn(() => undefined),
      run: fn(() => undefined),
    })),
    transaction: fn((_mode: string, callback: () => unknown) => callback()),
  };
}

describe("route composition loop 15 delegates", () => {
  it("propagates the config-generation read fence through settings and LLM route composition", async () => {
    const gateway = createGateway();
    const fence = new Error("settings generation is reconciling");
    gateway.readSettingsRevision.mockImplementation(() => {
      throw fence;
    });
    gateway.settingsRuntime.getSettings.mockImplementation(
      async () => ({ revision: gateway.readSettingsRevision() }) as RuntimeSettings,
    );
    const systemDeps = composeSystemRouteDependencies(gateway as never);
    const toolsDeps = composeToolsMcpRouteDependencies({ ...gateway, mcpAdministration: gateway } as never) as any;

    await expect(systemDeps.settings.getSettings()).rejects.toThrow(fence);
    expect(() => systemDeps.settings.getAuthRuntimeSettings()).toThrow(fence);
    await expect(toolsDeps.llm.getLlmConfigWithDetails()).rejects.toThrow(fence);
  });

  it("reads the skills again once an undo changed a skill file", async () => {
    const gateway = createGateway();
    const { autonomyControl } = composeSystemRouteDependencies(gateway as never);
    const undo = async (...results: unknown[]) => {
      gateway.autonomyControlService.revertAutonomousChangesSince.mockResolvedValueOnce({ results } as never);
      return await autonomyControl.revertAutonomousChangesSince("2026-12-24T00:00:00.000Z", {});
    };

    await undo({ kind: "curator_archive", status: "reverted" }, { kind: "skill_revision", status: "failed" });
    expect(gateway.reloadSkills).not.toHaveBeenCalled();

    const results = [{ kind: "skill_revision", status: "reverted" }];
    await expect(undo(...results)).resolves.toEqual({ results });
    expect(gateway.reloadSkills).toHaveBeenCalledTimes(1);
  });

  it("wires system route dependencies to runtime services and settings helpers", async () => {
    const gateway = createGateway();
    const readSettings = gateway.settingsRuntime.getSettings;
    const deps = composeSystemRouteDependencies(gateway as never) as any;

    expect(deps.assembly.createAssemblyRun({ goal: "ship" })).toEqual({ input: { goal: "ship" }, runId: "assembly-1" });
    expect(deps.assembly.getAssemblyRunDetail("run-1")).toEqual({ runId: "run-1" });
    expect(deps.assembly.listAssemblyReputations(3)).toEqual([{ limit: 3 }]);
    expect(deps.assembly.listAssemblyRuns(2)).toEqual([{ limit: 2, runId: "assembly-1" }]);
    await expect(deps.autonomyControl.setKillSwitch(false, 8)).resolves.toEqual({
      revision: 9,
      killSwitchEngaged: false,
    });
    expect(gateway.autonomyControlService.setKillSwitch).toHaveBeenCalledWith(false, 8);
    expect(deps.costs.storage).toBe(gateway.storage);
    expect(deps.media).toBe(gateway.mediaVoiceService);
    expect(deps.settings.createPersonality({ name: "Guide" })).toEqual({ input: { name: "Guide" } });
    expect(deps.settings.deletePersonality("guide")).toEqual({ id: "guide", deleted: true });
    expect(await deps.settings.getAuthRuntimeSettings()).toMatchObject({ method: "getAuthRuntimeSettings" });
    expect(deps.settings.getPersonalityCatalog()).toEqual([{ id: "default" }]);
    expect(readSettings).not.toHaveBeenCalled();
    expect(await deps.settings.getSettings()).toEqual({ revision: 8 });
    expect(gateway.llmService.withPublicCodexStatusSnapshot).toHaveBeenCalledExactlyOnceWith(readSettings);
    expect(readSettings).toHaveBeenCalledOnce();
    expect(deps.settings.setDefaultPersonality("guide")).toEqual({ id: "guide" });
    expect(deps.settings.updatePersonality("guide", { tone: "direct" })).toEqual({
      id: "guide",
      input: { tone: "direct" },
    });
    await expect(deps.settings.updateSettings({ deploymentProfile: "trusted_local" })).resolves.toMatchObject({
      method: "updateSettings",
      input: { deploymentProfile: "trusted_local" },
    });
    expect(deps.tasks).toBe(gateway.taskLifecycleService);
    expect(deps.voice).toBe(gateway.mediaVoiceService);
    expect(await deps.workspaces.createWorkspace({ name: "Ops" })).toMatchObject({ method: "createWorkspace" });
  });

  it("wires memory, knowledge, capability, improvement, and skill route dependencies", async () => {
    const gateway = createGateway();
    const deps = composeMemoryKnowledgeRouteDependencies(gateway as never) as any;

    expect(deps.capabilities).toBe(gateway.capabilitySystemService);
    expect(deps.curator.listCuratorStatus()).toMatchObject({ cycleDays: 7 });
    expect(deps.curator.archiveCuratorSkill({ skillId: "skill-1", confirm: true })).toMatchObject({ archived: true });
    expect(deps.curator.pruneCuratorSkill({ skillId: "skill-1", confirm: true })).toMatchObject({ pruned: true });
    expect(deps.curator.listCuratorArchived()).toMatchObject({ items: [] });
    expect(deps.evidence.listEnvelopes({ limit: 1 })).toEqual({ input: { limit: 1 }, items: [] });
    expect(await deps.improvement.audit.getSkillActivationPolicy()).toEqual({ defaultState: "enabled" });
    expect(await deps.improvement.audit.listCapabilityCatalog("chat")).toEqual([{ scope: "chat" }]);
    expect(await deps.improvement.audit.listCapabilityProposals(4)).toEqual([{ limit: 4 }]);
    expect(await deps.improvement.audit.listSkillImportHistory(5)).toEqual([{ limit: 5 }]);
    expect(await deps.improvement.audit.listSkills()).toEqual([{ skillId: "skill-1" }]);
    expect(deps.improvement.improvement).toBe(gateway.improvementService);
    expect(deps.knowledge.knowledgeDocsIngest({ source: "doc" })).toMatchObject({ realtimeType: "knowledge" });
    // The knowledge port exposes exactly the route methods: the approval result plus the five facade operations.
    expect(Object.keys(deps.knowledge).sort()).toEqual([...knowledgeRouteMethods].sort());
    for (const method of knowledgeRouteMethods) expect(typeof deps.knowledge[method]).toBe("function");
    expect(deps.memory).toBe(gateway.memoryLifecycleService);
    expect(await deps.skills.bulkSetSkillState(["skill-1"], "disabled", "test", { "skill-1": 3 })).toEqual([
      {
        skillIds: ["skill-1"],
        state: "disabled",
        note: "test",
        expectedRevisionsBySkillId: { "skill-1": 3 },
      },
    ]);
    expect(await deps.skills.getSkillActivationPolicy()).toEqual({ defaultState: "enabled" });
    expect(await deps.skills.installSkillImport({ url: "https://example.test" })).toEqual({
      input: { url: "https://example.test" },
      installed: true,
    });
    expect(await deps.skills.listSkillEvaluationRuns("skill-1")).toEqual({
      items: [{ skillId: "skill-1", skills: [{ skillId: "skill-1" }] }],
    });
    expect(await deps.skills.listSkillImportHistory(2)).toEqual([{ limit: 2 }]);
    expect(await deps.skills.listSkillSources("browser", 3)).toEqual({ query: "browser", limit: 3, items: [] });
    expect(await deps.skills.listSkills()).toEqual([{ skillId: "skill-1" }]);
    expect(await deps.skills.lookupSkillSources("browser", 4)).toEqual({ queryOrUrl: "browser", limit: 4, items: [] });
    expect(await deps.skills.previewSkillEvaluation("skill-1", { rubric: "strict" })).toEqual({
      run: { skillId: "skill-1", input: { rubric: "strict" }, preview: true },
    });
    expect(await deps.skills.runSkillEvaluation("skill-1", { rubric: "strict" })).toEqual({
      skillId: "skill-1",
      input: { rubric: "strict" },
      run: true,
    });
    expect(await deps.skills.getSkillEvaluationRun("run-1")).toMatchObject({ runId: "run-1" });
    expect(await deps.skills.createSkillEvaluationProposal("run-1")).toMatchObject({ proposalId: "proposal-1" });
    expect(await deps.skills.reloadSkills()).toEqual([{ skillId: "skill-1", reloaded: true }]);
    expect(await deps.skills.resolveSkillActivation({ skillId: "skill-1" })).toEqual({
      input: { skillId: "skill-1" },
      resolved: true,
    });
    expect(await deps.skills.setSkillState("skill-1", "enabled", "ok", 3)).toEqual({
      skillId: "skill-1",
      state: "enabled",
      note: "ok",
      expectedRevision: 3,
    });
    expect(await deps.skills.updateSkillActivationPolicy({ defaultState: "disabled" }, 5)).toEqual({
      input: { defaultState: "disabled" },
      expectedRevision: 5,
      updated: true,
    });
    expect(await deps.skills.validateSkillImport({ url: "https://example.test" })).toEqual({
      input: { url: "https://example.test" },
      valid: true,
    });
  });

  it("wires tools, MCP, LLM, secret, and tool-invocation route dependencies", async () => {
    const gateway = createGateway();
    const deps = composeToolsMcpRouteDependencies({ ...gateway, mcpAdministration: gateway } as never) as any;
    const attribution = { workspaceId: "workspace-a", operationId: "route-operation-1" };

    expect(deps.llm.createChatCompletion({ messages: [] }, attribution)).toEqual({
      request: { messages: [] },
      id: "completion-1",
    });
    expect(gateway.createChatCompletion).toHaveBeenCalledWith({ messages: [] }, attribution);
    await expect(deps.llm.generateImage({ prompt: "ship" }, attribution)).resolves.toEqual({
      input: { prompt: "ship" },
      imageId: "image-1",
    });
    expect(gateway.llmService.generateImage).toHaveBeenCalledTimes(1);
    expect(gateway.llmService.generateImage).toHaveBeenCalledWith({ prompt: "ship" }, attribution);
    expect(await deps.llm.getOpenAICodexOAuthStatus()).toEqual({ connected: true });
    expect(await deps.llm.getLlmConfigWithDetails()).toMatchObject({
      activeProviderId: "openai",
      providerConfigs: [{ providerId: "openai" }],
    });
    expect(deps.llm.listLlmModels("openai")).toEqual([{ providerId: "openai", model: "gpt" }]);
    expect(await deps.llm.listLlmProviders()).toEqual([{ providerId: "openai" }]);
    // Each of these reads the ChatGPT sign-in, which may take seconds on Windows, before it builds its answer.
    expect(gateway.llmService.withPublicCodexStatusSnapshot).toHaveBeenCalledTimes(3);
    expect(deps.llm.pollOpenAICodexOAuthDeviceFlow("flow-1")).toEqual({ flowId: "flow-1", status: "pending" });
    expect(deps.llm.previewLlmModels({ providerId: "openai" })).toEqual({
      input: { providerId: "openai" },
      models: [],
    });
    expect(deps.llm.startOpenAICodexOAuthDeviceFlow()).toEqual({ flowId: "flow-1" });
    expect(deps.llm.deleteOpenAICodexOAuthCredential()).toEqual({ deleted: true });
    await expect(deps.llm.updateLlmConfig({ expectedRevision: 8, activeProviderId: "openai" })).resolves.toEqual({
      revision: 9,
      input: { activeProviderId: "openai" },
      updated: true,
    });
    expect(gateway.settingsRuntime.updateSettings).toHaveBeenCalledWith({
      expectedRevision: 8,
      llm: { activeProviderId: "openai" },
    });

    await expect(deps.mcp.completeMcpOAuth("server-1", "code", "state")).resolves.toMatchObject({
      method: "completeMcpOAuth",
    });
    await expect(deps.mcp.connectMcpServer("server-1")).resolves.toMatchObject({ method: "connectMcpServer" });
    await expect(deps.mcp.createMcpServer({ label: "Server" })).resolves.toMatchObject({
      method: "createMcpServer",
    });
    await expect(deps.mcp.deleteMcpServer("server-1")).resolves.toMatchObject({ method: "deleteMcpServer" });
    await expect(deps.mcp.disconnectMcpServer("server-1")).resolves.toMatchObject({
      method: "disconnectMcpServer",
    });
    expect(deps.mcp.invokeMcpTool({ serverId: "server-1" })).toEqual({
      input: { serverId: "server-1" },
      mcp: true,
    });
    await expect(deps.mcp.listMcpServers()).resolves.toEqual([{ serverId: "server-1" }]);
    await expect(deps.mcp.listMcpTemplateDiscovery()).resolves.toMatchObject({
      method: "listMcpTemplateDiscovery",
    });
    await expect(deps.mcp.listMcpTemplates()).resolves.toEqual([{ templateId: "template-1" }]);
    await expect(deps.mcp.listMcpTools("server-1")).resolves.toEqual([{ serverId: "server-1", toolName: "tool-1" }]);
    await expect(deps.mcp.runMcpServerHealthCheck("server-1")).resolves.toMatchObject({
      method: "runMcpServerHealthCheck",
    });
    await expect(deps.mcp.startMcpOAuth("server-1")).resolves.toMatchObject({ method: "startMcpOAuth" });
    await expect(deps.mcp.updateMcpServer("server-1", { label: "new" })).resolves.toMatchObject({
      method: "updateMcpServer",
    });
    await expect(deps.mcp.updateMcpServerPolicy("server-1", { allowed: true })).resolves.toMatchObject({
      method: "updateMcpServerPolicy",
    });
    // The route's actor reaches the admin service in the review it audits from; the audit is that service's, not the route's.
    const onCommitted = vi.fn();
    await deps.mcp.updateMcpServerPolicy(
      "server-1",
      { approvalPosture: "reads_free", expectedRevision: "r1" },
      onCommitted,
      { actorId: "token:ab12" },
    );
    expect(mocks.updateMcpServerPolicy).toHaveBeenLastCalledWith(
      gateway,
      "server-1",
      { approvalPosture: "reads_free" },
      {
        expectedRevision: "r1",
        onCommitted,
        actorId: "token:ab12",
      },
    );
    expect("appendApprovalsAudit" in deps.mcp).toBe(false);

    await expect(deps.secrets.deleteProviderSecret("openai", 8, "all")).resolves.toEqual({
      method: "deleteProviderSecret",
      input: { providerId: "openai", expectedRevision: 8, storage: "all" },
    });
    expect(deps.secrets.getProviderSecretStatus("openai")).toEqual({
      providerId: "openai",
      hasSecret: true,
      source: "env",
    });
    await expect(deps.secrets.saveProviderSecret("openai", "secret", 8, "env", "OPENAI_API_KEY")).resolves.toEqual({
      method: "saveProviderSecret",
      input: {
        providerId: "openai",
        apiKey: "secret",
        expectedRevision: 8,
        storage: "env",
        envVar: "OPENAI_API_KEY",
      },
    });
    expect(gateway.persistLlmConfig).not.toHaveBeenCalled();

    expect(deps.tools.createToolGrant({ scope: "session" })).toEqual({
      input: { scope: "session" },
      grantId: "grant-1",
    });
    await expect(
      deps.tools.evaluateToolAccess({ sessionId: "session-1", toolName: "browser.search" }),
    ).resolves.toMatchObject({
      allowed: true,
      input: { sessionId: "session-1", toolName: "browser.search", workspaceId: "workspace-a" },
    });
    await expect(
      deps.tools.evaluateToolAccess({ sessionId: "missing", toolName: "browser.search", workspaceId: "explicit" }),
    ).resolves.toMatchObject({
      input: { sessionId: "missing", toolName: "browser.search", workspaceId: "explicit" },
    });
    await expect(
      deps.tools.evaluateToolAccess({ sessionId: "missing", toolName: "browser.search" }),
    ).resolves.toMatchObject({
      input: { sessionId: "missing", toolName: "browser.search", workspaceId: "default" },
    });
    expect(deps.tools.listToolCatalog()).toEqual([{ name: "browser.search" }]);
    await expect(deps.tools.listToolGrants("session", "session-1", 9)).resolves.toEqual([
      { scope: "session", scopeRef: "session-1", limit: 9 },
    ]);
    expect(deps.tools.revokeToolGrant("grant-1", "operator-test")).toEqual({
      grantId: "grant-1",
      revoked: true,
      revokedBy: "operator-test",
    });
    expect(deps.toolsInvoke.getDeploymentProfile()).toBe("local_dev");
    expect(deps.toolsInvoke.invokeTool({ toolName: "browser.search" })).toEqual({
      input: { toolName: "browser.search" },
      tool: true,
    });
    expect(deps.toolsInvoke.isFeatureEnabled("computerUseGuardrailsV1Enabled")).toBe(true);
  });

  it("surfaces the daily spending refusal from image dispatch without calling the provider", async () => {
    const gateway = createGateway(5);
    const paid = { credential: { usagePool: "standard" } } as const;
    const limit = new DailySpendingLimit(
      gateway.storage,
      { describeCallBilling: () => paid },
      () => gateway.config.assistant.budgets,
    );
    const send = vi.fn(async (input: unknown) => ({ input, imageId: "image-1" }));
    gateway.llmService.generateImage.mockImplementationOnce(async (input) => {
      await limit.authorize(paid);
      return send(input);
    });
    const deps = composeToolsMcpRouteDependencies({ ...gateway, mcpAdministration: gateway } as never) as any;

    await expect(deps.llm.generateImage({ prompt: "ship" }, { operationId: "route-operation-2" })).rejects.toThrow(
      DailySpendingLimitError,
    );
    expect(gateway.llmService.generateImage).toHaveBeenCalledTimes(1);
    expect(gateway.storage.costLedger.summary).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});
