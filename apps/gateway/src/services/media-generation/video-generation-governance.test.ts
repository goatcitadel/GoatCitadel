import type { ApprovalRequest, ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import { ToolPolicyEngine } from "@goatcitadel/policy-engine";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TempMigratedStorages } from "../migrated-storage.test-support.js";
import { createVideoGenerationGovernance } from "./video-generation-governance.js";
import { parseVideoStartPayload } from "./video-generation-workflow.js";
import {
  approveVideoFollowUps,
  buildVideoPreapprovalTerms,
  matchesVideoPreapprovalTerms,
  projectVideoPreapprovalGrantUses,
  readVideoPreapprovalTerms,
  resolveVideoPreapprovalScope,
  videoPreapprovalGrantKey,
  videoPreapprovalSlotIds,
  VIDEO_PREAPPROVAL_TOOL_PATTERN,
} from "./video-generation-preapproval.js";

const invoke: ToolInvokeRequest = {
  toolName: "video.generate",
  args: { action: "start", prompt: "A small goat", durationSeconds: 8 },
  sessionId: "session",
  workspaceId: "workspace",
  turnId: "turn",
  toolRunId: "tool",
  agentId: "agent",
};

function fixture() {
  const options: { providerId?: "openrouter" | "google"; enabled?: boolean } = {};
  const approval = vi.fn<() => Promise<ApprovalRequest>>();
  const authority = createVideoGenerationGovernance({
    settings: () => options,
    providerReady: () => true,
    enabled: async () => options.enabled ?? true,
    getApproval: approval,
  });
  return { authority, approval, options };
}

const stores = new TempMigratedStorages();
afterEach(() => stores.cleanup());

describe("video generation governance", () => {
  it("binds the opt-in to two follow-ups at the original estimate for one chat, backend and actor", () => {
    const scope = { workspaceId: "workspace", sessionId: "session", actorId: "actor" };
    const quote = { providerId: "openrouter" as const, model: "google/veo-3.1", estimatedCostUsd: 3.2 };
    const terms = buildVideoPreapprovalTerms("approval", scope, quote);
    expect(terms).toMatchObject({
      sourceApprovalId: "approval",
      maxPerVideoCents: 320,
      estimatedTotalCents: 960,
      slots: 2,
      durationMs: 3_600_000,
    });
    expect(matchesVideoPreapprovalTerms(terms, scope, { ...quote, estimatedCostUsd: 3.2 })).toBe(true);
    expect(matchesVideoPreapprovalTerms(terms, scope, { ...quote, estimatedCostUsd: 3.21 })).toBe(false);
    expect(matchesVideoPreapprovalTerms(terms, { ...scope, sessionId: "other" }, quote)).toBe(false);
    expect(matchesVideoPreapprovalTerms(terms, { ...scope, workspaceId: "other" }, quote)).toBe(false);
    expect(matchesVideoPreapprovalTerms(terms, { ...scope, actorId: "other" }, quote)).toBe(false);
    expect(matchesVideoPreapprovalTerms(terms, scope, { ...quote, model: "different" })).toBe(false);
    expect(matchesVideoPreapprovalTerms(terms, scope, { ...quote, providerId: "google" })).toBe(false);
  });
  it("persists and audits only an authenticated decision for the current quote", async () => {
    const raw = stores.open();
    const storage = createSqliteAsyncStorage(raw);
    const scope = { workspaceId: "workspace", sessionId: "session", actorId: "operator" };
    const requestHash = "a".repeat(64);
    const approval = raw.approvals.create({
      kind: "video.generate",
      riskLevel: "caution",
      payload: invoke.args,
      preview: {
        videoPreapprovalOffered: true,
        videoRequestHash: requestHash,
        videoGeneration: { providerId: "openrouter", model: "google/veo-3.1", estimatedCostUsd: 3.2 },
      },
      linkage: { sessionId: scope.sessionId, workspaceId: scope.workspaceId, turnId: invoke.turnId },
    });
    raw.pendingApprovalActions.upsertPending({
      approvalId: approval.approvalId,
      actionType: "tool.invoke",
      request: { ...invoke },
    });
    const approveOnce = vi.fn(async (_sessionId: string, approvalId: string, actorId: string) => {
      raw.approvals.resolve(approvalId, { decision: "approve", resolvedBy: actorId });
    });
    const ports = { storage, approveOnce, resolveScope: vi.fn(async () => scope) };
    const input = { sessionId: scope.sessionId, actorId: scope.actorId, approvalId: approval.approvalId, requestHash };
    await expect(approveVideoFollowUps(ports, { ...input, actorId: "other" })).rejects.toThrow(/same operator/);
    await expect(approveVideoFollowUps(ports, { ...input, sessionId: "other" })).rejects.toThrow(/does not offer/);
    await expect(approveVideoFollowUps(ports, { ...input, requestHash: "b".repeat(64) })).rejects.toThrow(
      /does not offer/,
    );
    expect(approveOnce).not.toHaveBeenCalled();
    const first = await approveVideoFollowUps(ports, input);
    expect(first.grant).toMatchObject({
      toolPattern: VIDEO_PREAPPROVAL_TOOL_PATTERN,
      scopeRef: scope.sessionId,
      grantType: "ttl",
    });
    const grant = first.grant!;
    expect(Date.parse(grant.expiresAt!) - Date.parse(grant.createdAt)).toBe(3_600_000);
    await expect(approveVideoFollowUps(ports, input)).resolves.toEqual(first);
    expect(approveOnce).toHaveBeenCalledOnce();
    expect(raw.systemSettings.get(`video_preapproval_approval_v1:${approval.approvalId}`)?.value).toBe(grant.grantId);
    expect(raw.systemSettings.get(videoPreapprovalGrantKey(grant.grantId))?.value).toMatchObject({
      sourceApprovalId: approval.approvalId,
      actorId: scope.actorId,
      slots: 2,
      maxPerVideoCents: 320,
      estimatedTotalCents: 960,
    });
    raw.toolGrants.revoke(grant.grantId, undefined, scope.actorId);
    expect(raw.toolGrants.listActive("session", scope.sessionId)).toEqual([]);
  }, 20_000);

  it("retains the estimated quote and runs only after canonical approval even in policy bypass mode", async () => {
    const raw = stores.open();
    const storage = createSqliteAsyncStorage(raw);
    const governance = createVideoGenerationGovernance({
      settings: () => ({ providerId: "openrouter" }),
      providerReady: () => true,
      enabled: async () => true,
      getApproval: (id) => storage.approvals.get(id),
    });
    const config: ToolPolicyConfig = {
      tools: { allow: ["*"], deny: [], approvalMode: "bypass" },
      agents: {},
      sandbox: {
        writeJailRoots: [],
        readOnlyRoots: [],
        networkAllowlist: [],
        riskyShellPatterns: [],
        requireApprovalForRiskyShell: true,
      },
    };
    const generateChatVideo = vi.fn(async (request: ToolInvokeRequest) => ({
      authorizationId: await governance.authorizeStart(
        request,
        parseVideoStartPayload(request.args, { workspaceId: "workspace", sessionId: "session" }, "openrouter"),
      ),
    }));
    const engine = new ToolPolicyEngine(config, storage, undefined, {
      resolveExecutionRestriction: governance.inspect,
      generateChatVideo,
    });
    const proposal = await engine.invoke({ ...invoke, approvedByApprovalId: "made-up" });
    expect(proposal.outcome).toBe("approval_required");
    expect(generateChatVideo).not.toHaveBeenCalled();
    const id = proposal.approvalId!;
    const approval = raw.approvals.get(id);
    expect(approval.linkage).toMatchObject({ workspaceId: "workspace", sessionId: "session", turnId: "turn" });
    expect(approval.preview.videoGeneration).toMatchObject({
      providerId: "openrouter",
      model: "google/veo-3.1",
      durationSeconds: 8,
      estimatedCostUsd: 3.2,
    });
    raw.approvals.resolve(id, { decision: "approve", resolvedBy: "operator" });
    raw.approvalEvents.append({
      approvalId: id,
      eventType: "resolved",
      actorId: "operator",
      payload: { decision: "approve", outcome: "approved" },
    });
    await expect(engine.executeApprovedAction(id)).resolves.toMatchObject({
      outcome: "executed",
      result: { authorizationId: id },
    });
    expect(generateChatVideo).toHaveBeenCalledOnce();
  }, 20_000);

  it("keeps deny-wins and rechecks an unused slot immediately before provider dispatch", async () => {
    const raw = stores.open();
    const storage = createSqliteAsyncStorage(raw);
    const scope = { workspaceId: "workspace", sessionId: "session", actorId: "operator" };
    const terms = buildVideoPreapprovalTerms("approved-source", scope, {
      providerId: "openrouter",
      model: "google/veo-3.1",
      estimatedCostUsd: 3.2,
    });
    const grant = raw.toolGrants.createTtlForDuration(
      {
        toolPattern: VIDEO_PREAPPROVAL_TOOL_PATTERN,
        scope: "session",
        scopeRef: "session",
        createdBy: "operator",
        decision: "allow",
      },
      terms.durationMs,
    );
    raw.systemSettings.set(videoPreapprovalGrantKey(grant.grantId), terms);
    const canDispatch = vi.fn(async () => true);
    const resolveScope = vi.fn<() => Promise<typeof scope | undefined>>(async () => scope);
    const governance = createVideoGenerationGovernance({
      settings: () => ({ providerId: "openrouter" }),
      providerReady: () => true,
      enabled: async () => true,
      getApproval: vi.fn(),
      preapproval: {
        resolveScope,
        canOffer: async () => true,
        listActive: (sessionId) => storage.toolGrants.listActive("session", sessionId),
        getGrant: (id) => storage.toolGrants.get(id),
        getTerms: (grants) => readVideoPreapprovalTerms(storage, grants),
        getRuns: (ids) => storage.durableRuns.getRunsByIds(ids),
        findActiveGrant: (id) => storage.toolGrants.findActive(id),
        canDispatch,
      },
    });
    expect(await governance.inspect(invoke, "proposal")).toBeUndefined();
    await expect(projectVideoPreapprovalGrantUses(storage, [grant])).resolves.toMatchObject([{ usesRemaining: 2 }]);
    const generateChatVideo = vi.fn();
    const engine = new ToolPolicyEngine(
      {
        tools: { allow: ["*"], deny: ["video.generate"], approvalMode: "bypass" },
        agents: {},
        sandbox: {
          writeJailRoots: [],
          readOnlyRoots: [],
          networkAllowlist: [],
          riskyShellPatterns: [],
          requireApprovalForRiskyShell: true,
        },
      },
      storage,
      undefined,
      { resolveExecutionRestriction: governance.inspect, generateChatVideo },
    );
    await expect(engine.invoke(invoke)).resolves.toMatchObject({ outcome: "blocked" });
    expect(generateChatVideo).not.toHaveBeenCalled();

    const payload = parseVideoStartPayload(invoke.args, scope, "openrouter");
    const candidate = (await governance.findFollowUp(invoke, payload))!;
    const run = raw.durableRuns.createRun({
      runId: videoPreapprovalSlotIds(grant.grantId)[0],
      workflowKey: "media.video.generate",
      payload,
      metadata: {
        videoPreapprovalGrantId: grant.grantId,
        videoPreapprovalSourceApprovalId: candidate.sourceApprovalId,
        videoEstimatedCostUsd: candidate.estimatedCostUsd,
        videoRequestHash: candidate.hash,
        turnId: invoke.turnId,
        toolRunId: invoke.toolRunId,
      },
    });
    await expect(governance.assertRunAuthority(run)).resolves.toBeUndefined();
    await expect(projectVideoPreapprovalGrantUses(storage, [grant])).resolves.toMatchObject([{ usesRemaining: 1 }]);
    canDispatch.mockResolvedValue(false);
    await expect(governance.assertRunAuthority(run)).rejects.toThrow(/requires approval/);
    resolveScope.mockResolvedValue(undefined);
    expect(await governance.inspect(invoke, "proposal")).toMatchObject({ kind: "review" });
    resolveScope.mockResolvedValue(scope);
    canDispatch.mockResolvedValue(true);
    const hostClock = vi.spyOn(Date, "now");
    try {
      hostClock.mockReturnValue(Date.parse("2099-01-01T00:00:00Z"));
      await expect(governance.assertRunAuthority(run)).resolves.toBeUndefined();
      raw.db
        .prepare("UPDATE tool_grants SET expires_at = ? WHERE grant_id = ?")
        .run("2000-01-01T00:00:00.000Z", grant.grantId);
      hostClock.mockReturnValue(Date.parse("1900-01-01T00:00:00Z"));
      await expect(governance.assertRunAuthority(run)).rejects.toThrow(/expired/);
    } finally {
      hostClock.mockRestore();
    }
    raw.toolGrants.revoke(grant.grantId, undefined, scope.actorId);
    await expect(governance.assertRunAuthority(run)).rejects.toThrow(/revoked/);
    await expect(governance.assertRunAuthority(run, true)).resolves.toBeUndefined();
    expect(await governance.inspect(invoke, "proposal")).toMatchObject({ kind: "review" });
  }, 20_000);

  it("keeps the offer closed for external content, remote hardened, and noninteractive work", async () => {
    const storage = {
      chatTurnTraces: { get: vi.fn(async () => ({ sessionId: "session", userMessageId: "message", mode: "chat" })) },
      chatMessages: {
        get: vi.fn(async () => ({ sessionId: "session", sourceAuthority: "operator", actorType: "user" })),
      },
      chatSessionMeta: { get: vi.fn(async () => ({ workspaceId: "workspace", lifecycleStatus: "active" })) },
    } as unknown as Parameters<typeof resolveVideoPreapprovalScope>[0];
    const request: ToolInvokeRequest = {
      ...invoke,
      policyContext: { surface: "chat", authActorId: "operator", authActorSource: "loopback" },
    };
    await expect(resolveVideoPreapprovalScope(storage, request, false)).resolves.toEqual({
      workspaceId: "workspace",
      sessionId: "session",
      actorId: "operator",
    });
    await expect(resolveVideoPreapprovalScope(storage, request, true)).resolves.toBeUndefined();
    await expect(
      resolveVideoPreapprovalScope(
        storage,
        {
          ...request,
          policyContext: { ...request.policyContext, authActorSource: "none" },
        },
        false,
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveVideoPreapprovalScope(
        storage,
        {
          ...request,
          policyContext: {
            ...request.policyContext,
            agentCeiling: { version: 1, layers: [{ source: "agent:qa@5", alwaysAsk: ["*"] }] },
          },
        },
        false,
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveVideoPreapprovalScope(
        storage,
        {
          ...request,
          sourceAttribution: [{ sourceType: "url", sourceRef: "fixture", trustLevel: "untrusted_external" }],
        },
        false,
      ),
    ).resolves.toBeUndefined();
  });

  it("does not enable a paid backend from keychain readiness alone", async () => {
    const { authority } = fixture();
    expect(authority.selectedProvider()).toBeUndefined();
    expect(await authority.inspect(invoke, "proposal")).toMatchObject({ kind: "block" });
  });

  it("requires approval with the selected provider, resolved model, duration and estimated cost", async () => {
    const { authority, options } = fixture();
    options.providerId = "openrouter";
    expect(await authority.inspect(invoke, "proposal")).toMatchObject({
      kind: "review",
      preview: {
        videoGeneration: {
          providerId: "openrouter",
          model: "google/veo-3.1",
          durationSeconds: 8,
          estimatedCostUsd: 3.2,
        },
      },
    });
    const payload = parseVideoStartPayload(
      invoke.args,
      { sessionId: "session", workspaceId: "workspace" },
      "openrouter",
    );
    await expect(authority.authorizeStart(invoke, payload)).rejects.toThrow(/approval/i);
  });

  it("binds the approved quote to the exact tool run, arguments, and selected provider", async () => {
    const { authority, approval, options } = fixture();
    options.providerId = "openrouter";
    const restriction = await authority.inspect(invoke, "proposal");
    if (restriction?.kind !== "review") throw new Error("Missing approval preview");
    approval.mockResolvedValue({
      approvalId: "approval",
      kind: "video.generate",
      status: "approved",
      preview: restriction.preview,
      linkage: { workspaceId: "workspace", sessionId: "session", turnId: "turn" },
    } as ApprovalRequest);
    const payload = parseVideoStartPayload(
      invoke.args,
      { sessionId: "session", workspaceId: "workspace" },
      "openrouter",
    );
    await expect(authority.authorizeStart({ ...invoke, approvedByApprovalId: "approval" }, payload)).resolves.toBe(
      "approval",
    );
    await expect(
      authority.authorizeStart({ ...invoke, toolRunId: "different", approvedByApprovalId: "approval" }, payload),
    ).rejects.toThrow(/approval/i);
    const raw = stores.open();
    const run = raw.durableRuns.createRun({
      workflowKey: "media.video.generate",
      payload,
      metadata: { videoAuthorizationId: "approval", turnId: invoke.turnId, toolRunId: invoke.toolRunId },
    });
    await expect(authority.assertRunAuthority(run)).resolves.toBeUndefined();
    options.providerId = "google";
    await expect(authority.authorizeStart({ ...invoke, approvedByApprovalId: "approval" }, payload)).rejects.toThrow(
      /selection/i,
    );
    await expect(authority.assertRunAuthority(run)).rejects.toThrow(/selection/i);
    await expect(authority.assertRunAuthority(run, true)).resolves.toBeUndefined();

    options.providerId = "openrouter";
    options.enabled = false;
    await expect(authority.assertRunAuthority(run)).rejects.toThrow(/selection/i);
    await expect(authority.assertRunAuthority(run, true)).resolves.toBeUndefined();
    await expect(
      authority.assertRunAuthority({ ...run, metadata: { ...run.metadata, toolRunId: "different" } }, true),
    ).rejects.toThrow(/approval/i);
  });

  it("does not accept a caller's claimed approval", async () => {
    const { authority, options } = fixture();
    options.providerId = "google";
    const payload = parseVideoStartPayload(invoke.args, { sessionId: "session", workspaceId: "workspace" }, "google");
    await expect(
      authority.authorizeStart(
        {
          ...invoke,
          consentContext: { source: "ui", reason: "approval:claimed" },
        },
        payload,
      ),
    ).rejects.toThrow(/operator approval/i);
  });
});
