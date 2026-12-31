import type { ToolAccessEvaluateRequest, ToolPolicyActorContext } from "@goatcitadel/contracts";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:sqlite", () => ({
  DatabaseSync: class DatabaseSync {},
  StatementSync: class StatementSync {},
}));

import { filterBasePromptToolsetByPolicy } from "./base-prompt-capability-catalog.js";
import {
  WORKSPACE_HAS_NO_CITADEL,
  resolveBasePromptPolicyScope,
  withBasePromptPolicyScope,
} from "./base-prompt-policy-scope.js";
import { GatewayService } from "./gateway-service.js";
import { ObsidianTools } from "./obsidian-tools.js";

const SCOPE = { sessionId: "session-1", workspaceId: "workspace-1", mode: "chat" } as const;
const TOOL_NAMES = [
  "fs.list",
  "fs.read",
  "fs.write",
  "fs.patch",
  "shell.exec",
  "documents.create",
  "artifacts.create",
  "browser.search",
  "browser.read",
  "memory.search",
  "time.now",
  "user_input.request",
];

/** The skills reader of a chat whose agent sets no limits. */
function unlimitedSkills(listCatalog: (...args: never[]) => Promise<unknown[]>) {
  const reader = { listCatalog, limitedTo: () => reader };
  return reader;
}

function createGateway(
  profile: { profileId: string; deny: string[]; askFirst: string[] },
  workspace: { citadelId?: string } = { citadelId: "personal" },
) {
  const gateway = Object.create(GatewayService.prototype) as GatewayService & Record<string, unknown>;
  const counters = {
    resolveContext: vi.fn(async () => ({ permissionProfile: profile })),
    findWorkspace: vi.fn(async () => workspace),
    sessionProject: vi.fn(async () => undefined),
  };
  // The decision reads the probe request's resolved permission profile, so a probe that lost its policy context
  // would not match the per-tool path.
  const inspectAccess = vi.fn((request: ToolAccessEvaluateRequest) => {
    const resolved = request.policyContext?.permissionProfile as unknown as typeof profile | undefined;
    const denied = !resolved || resolved.deny.includes(request.toolName);
    return {
      toolName: request.toolName,
      allowed: !denied,
      requiresApproval: !denied && resolved.askFirst.includes(request.toolName),
      reasonCodes: denied ? ["policy_deny"] : ["allowed"],
      riskLevel: "safe",
    };
  });
  Object.assign(gateway, {
    config: {
      rootDir: "/repo",
      assistant: { workspaceDir: "workspace", deploymentProfile: "local", web: { firecrawl: { enabled: false } } },
    },
    policyEngine: { inspectAccess, createPromptCatalogInspector: vi.fn(() => inspectAccess) },
    workspaceTurnSkills: unlimitedSkills(vi.fn(async () => TOOL_NAMES.map((toolName) => ({ kind: "tool", toolName })))),
    storage: {
      chatSessionMeta: { get: vi.fn(async () => undefined) },
      chatSessionProjects: { get: counters.sessionProject },
      chatProjects: { find: vi.fn(async () => undefined) },
      chatDelegationSteps: {
        listParentsByChildSessionIds: vi.fn(async () => new Map()),
        get: vi.fn(async () => undefined),
      },
      workspaces: { find: counters.findWorkspace },
      permissionProfiles: { resolveContext: counters.resolveContext },
    },
    obsidianTools: new ObsidianTools(
      {
        systemSettings: { get: async () => undefined },
        integrationConnections: { list: async () => [] },
      } as never,
      { scopes: () => ({}) as never, isAllowed: async () => true },
    ),
  });
  return { gateway, counters, inspectAccess };
}

describe("resolveBasePromptCapabilityCatalog policy scope", () => {
  const profile = { profileId: "custom", deny: ["fs.write"], askFirst: ["shell.exec"] };

  it("starts a fresh advisory grant snapshot even for a second pass in the same session", async () => {
    const { gateway } = createGateway(profile);
    await gateway.resolveBasePromptCapabilityCatalog(SCOPE);
    await gateway.resolveBasePromptCapabilityCatalog(SCOPE);
    expect(gateway.policyEngine.createPromptCatalogInspector).toHaveBeenCalledTimes(2);
  });

  it("resolves the turn's policy context, Citadel and session project once for the whole catalog", async () => {
    const { gateway, counters } = createGateway(profile);
    const catalog = await gateway.resolveBasePromptCapabilityCatalog(SCOPE);

    expect(catalog.toolNames).toHaveLength(TOOL_NAMES.length - 1);
    expect(counters.resolveContext).toHaveBeenCalledTimes(1);
    expect(counters.findWorkspace).toHaveBeenCalledTimes(1);
    expect(counters.sessionProject).toHaveBeenCalledTimes(1);
  });

  it("reads a workspace without a Citadel once for the whole catalog and keeps the verdicts", async () => {
    const { gateway, counters, inspectAccess } = createGateway(profile, {});
    const catalog = await gateway.resolveBasePromptCapabilityCatalog(SCOPE);
    const { gateway: perToolGateway } = createGateway(profile, {});
    const perTool = await filterBasePromptToolsetByPolicy(
      { toolNames: TOOL_NAMES, skills: [] },
      SCOPE,
      (request) => perToolGateway.inspectToolAccess(request),
      "/repo/workspace/goatcitadel_out",
    );

    expect(counters.findWorkspace).toHaveBeenCalledTimes(1);
    expect(counters.resolveContext).toHaveBeenCalledTimes(1);
    expect(catalog.toolNames).toEqual(perTool.toolNames);
    expect(catalog.policyDeniedToolNames).toEqual(perTool.policyDeniedToolNames);
    expect(catalog.approvalRequiredToolNames).toEqual(perTool.approvalRequiredToolNames);
    // A workspace without a Citadel must not gain one in the shared scope: every probe carries none.
    expect(inspectAccess).toHaveBeenCalledTimes(TOOL_NAMES.length);
    for (const [probe] of inspectAccess.mock.calls) {
      expect(probe.citadelId).toBeUndefined();
    }
  });

  it("keeps one session project read per probe outside a catalog build", async () => {
    const { gateway, counters } = createGateway(profile);
    await filterBasePromptToolsetByPolicy(
      { toolNames: TOOL_NAMES, skills: [] },
      SCOPE,
      (request) => gateway.inspectToolAccess(request),
      "/repo/workspace/goatcitadel_out",
    );

    expect(counters.sessionProject).toHaveBeenCalledTimes(TOOL_NAMES.length);
  });

  it("lists no tool when the session's project cannot be read", async () => {
    const { gateway, counters } = createGateway(profile);
    counters.sessionProject.mockRejectedValue(new Error("project store unavailable"));
    const catalog = await gateway.resolveBasePromptCapabilityCatalog(SCOPE);

    expect(catalog.toolNames).toEqual([]);
    expect(catalog.policyDeniedToolNames).toEqual(TOOL_NAMES);
    expect(counters.sessionProject).toHaveBeenCalledTimes(1);
  });

  it("resolves the context the per-tool path resolves for a probe without one", async () => {
    const { gateway, counters } = createGateway(profile);
    await gateway.resolveBasePromptCapabilityCatalog(SCOPE);

    expect(counters.resolveContext).toHaveBeenCalledWith(
      expect.objectContaining({
        operatorId: "system",
        workspaceId: "workspace-1",
        sessionId: "session-1",
        surface: "chat",
        defaultProfileId: "safe",
      }),
    );
  });

  it("returns the same catalog as probing each tool with its own policy lookup", async () => {
    const { gateway } = createGateway(profile);
    const perTool = await filterBasePromptToolsetByPolicy(
      { toolNames: TOOL_NAMES, skills: [] },
      SCOPE,
      (request) => gateway.inspectToolAccess(request),
      "/repo/workspace/goatcitadel_out",
    );
    const { gateway: fresh } = createGateway(profile);
    const catalog = await fresh.resolveBasePromptCapabilityCatalog(SCOPE);

    const pick = (toolset: typeof catalog) => ({
      toolNames: toolset.toolNames,
      policyDeniedToolNames: toolset.policyDeniedToolNames,
      approvalRequiredToolNames: toolset.approvalRequiredToolNames,
    });
    expect(pick(perTool)).toEqual({
      toolNames: TOOL_NAMES.filter((name) => name !== "fs.write"),
      policyDeniedToolNames: ["fs.write"],
      approvalRequiredToolNames: ["shell.exec"],
    });
    expect(pick(catalog)).toEqual(pick(perTool));
  });

  it("never names a note tool while no vault is connected, not even as one that policy denies", async () => {
    const { gateway } = createGateway({ ...profile, deny: ["obsidian.append"] });
    const listCatalog = async () =>
      ["fs.read", "obsidian.search", "obsidian.append"].map((toolName) => ({ kind: "tool", toolName }));
    Object.assign(gateway, { workspaceTurnSkills: unlimitedSkills(listCatalog) });
    await expect(gateway.resolveBasePromptCapabilityCatalog(SCOPE)).resolves.toMatchObject({
      toolNames: ["fs.read"],
      policyDeniedToolNames: [],
    });
    await expect(gateway.resolveBasePromptCapabilityCatalog()).resolves.toMatchObject({ toolNames: ["fs.read"] });
  });

  it("lists the workspace's own learned skills and marks them as the operator's", async () => {
    const { gateway } = createGateway(profile);
    const listCatalog = vi.fn(async () => [
      { kind: "skill", title: "research", summary: "Look things up", category: "bundled" },
      { kind: "skill", title: "weekly-report", summary: " Write the report ", category: "self_generated" },
    ]);
    Object.assign(gateway, { workspaceTurnSkills: unlimitedSkills(listCatalog) });

    const catalog = await gateway.resolveBasePromptCapabilityCatalog(SCOPE);

    expect(listCatalog).toHaveBeenCalledWith("callable", SCOPE.workspaceId, SCOPE.sessionId);
    expect(catalog.skills).toEqual([
      { name: "research", summary: "Look things up", own: false },
      { name: "weekly-report", summary: "Write the report", own: true },
    ]);
  });

  it("lists no tool when the turn's policy context cannot be resolved", async () => {
    const { gateway, counters } = createGateway(profile);
    counters.resolveContext.mockRejectedValue(new Error("permission store unavailable"));
    const catalog = await gateway.resolveBasePromptCapabilityCatalog(SCOPE);

    expect(catalog.toolNames).toEqual([]);
    expect(catalog.policyDeniedToolNames).toEqual(TOOL_NAMES);
  });
});

describe("resolveBasePromptPolicyScope", () => {
  const policyContext = { permissionProfileId: "safe" } as ToolPolicyActorContext;

  it("returns the workspace, its Citadel and the resolved context, and leaves out an absent Citadel", async () => {
    const resolveToolPolicyContext = vi.fn(async () => policyContext);
    await expect(
      resolveBasePromptPolicyScope(resolveToolPolicyContext, async () => ({ citadelId: "c1" }), SCOPE),
    ).resolves.toEqual({ workspaceId: "workspace-1", citadelId: "c1", policyContext });
    const withoutCitadel = await resolveBasePromptPolicyScope(resolveToolPolicyContext, async () => undefined, SCOPE);
    expect(withoutCitadel).toMatchObject({ workspaceId: "workspace-1", policyContext });
    expect(withoutCitadel).not.toHaveProperty("citadelId");
    expect(WORKSPACE_HAS_NO_CITADEL in withoutCitadel).toBe(true);
  });
});

describe("withBasePromptPolicyScope", () => {
  it("keeps per-probe resolution for a scope without a workspace", async () => {
    const inspectToolAccess = vi.fn(async (request: ToolAccessEvaluateRequest) => request as never);
    const resolveToolPolicyContext = vi.fn();
    const findWorkspace = vi.fn();
    const probe = withBasePromptPolicyScope(
      { sessionId: "session-1", mode: "chat" },
      inspectToolAccess,
      resolveToolPolicyContext,
      findWorkspace,
    );
    const request = { toolName: "fs.read", agentId: "assistant", sessionId: "session-1" };
    await probe(request);

    expect(inspectToolAccess).toHaveBeenCalledWith(request);
    expect(resolveToolPolicyContext).not.toHaveBeenCalled();
    expect(findWorkspace).not.toHaveBeenCalled();
  });
});
