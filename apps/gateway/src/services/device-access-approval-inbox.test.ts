import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import type { ApprovalLifecycleHost } from "./approval-lifecycle-service.js";
import { ApprovalRuntimeService } from "./approval-runtime-service.js";
import { ApprovalWaitRunService } from "./approval-wait-run-service.js";
import { DEVICE_ACCESS_APPROVAL_KIND, DEVICE_ACCESS_REQUEST_TTL_MS } from "./device-access-helpers.js";
import { DeviceTokenVault } from "./device-token-vault.js";
import { InboxProjectionService, type InboxProjectionDependencies } from "./inbox-projection-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import {
  createDeviceAccessRequest,
  getAuthDeviceRequestById,
  getDeviceAccessRequestStatus,
  resolveDeviceAccessApproval,
  type SettingsAuthRuntimeDependencies,
} from "./settings-auth-service.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const WORKSPACES = ["default", "workspace-b"] as const;

/** The device-request owner, the approval lifecycle and the wait-run owner over one real database, as the Gateway wires them. */
function createGateway() {
  const db = storages.open({ transcriptsDir: ".", auditDir: "." });
  const storage = createSqliteAsyncStorage(db);
  const approvalWaitRunService = new ApprovalWaitRunService(
    { storage, isFeatureEnabled: async () => true, publishRealtime: async () => undefined },
    {
      createDurableRun: async (input) =>
        db.durableRuns.createRun({
          ...input,
          status: "waiting",
          metadata: { ...input.metadata, waitForEvent: input.waitForEvent },
        }),
      getDurableRun: async (runId) => db.durableRuns.getRun(runId),
      getRequestAttribution: () => ({ correlationId: "corr-phone", traceId: "trace-phone" }),
    },
  );
  const host = {
    storage,
    policyEngine: { listGrants: vi.fn(() => []) },
    hooksService: {
      runInlineHooks: vi.fn(async () => ({ blockedBy: undefined, patch: undefined })),
      enqueueAfterHooks: vi.fn(),
    },
    approvalWaitRunService,
    shellExplainerPolicy: { enabled: false, elevateOnDanger: "danger", autoRejectOnDanger: false },
    publishRealtime: vi.fn(async () => undefined),
    resolveApprovalHookWorkspaceId: vi.fn(async () => "default"),
    resolveDeviceAccessApproval: (
      current: ApprovalRequest,
      input: Parameters<typeof resolveDeviceAccessApproval>[2],
      context: Parameters<typeof resolveDeviceAccessApproval>[3],
    ) => resolveDeviceAccessApproval(deps, current, input, context),
    scheduleApprovalExplanation: vi.fn(),
    enqueueApprovalObservabilityEffects: vi.fn(async () => []),
    enqueueApprovalWaitMaterialization: vi.fn(async () => undefined),
    enqueueApprovalResolutionEffects: vi.fn(async () => []),
    requestApprovalEffectProcessing: vi.fn(),
    awaitApprovalResolutionEffects: vi.fn(async () => []),
  } as unknown as ApprovalLifecycleHost;
  const approvals = new ApprovalRuntimeService(host as never);
  const deps = {
    config: { assistant: { auth: { mode: "token" } } },
    gatewaySql: storage.gatewaySql,
    deviceTokenVault: new DeviceTokenVault(),
    storage,
    createApproval: approvals.createApproval.bind(approvals),
    enqueueApprovalResolutionEffects: vi.fn(async () => []),
    enqueueApprovalObservabilityEffects: vi.fn(async () => []),
    listApprovalEffects: vi.fn(async () => []),
  } as unknown as SettingsAuthRuntimeDependencies;
  const inbox = new InboxProjectionService({
    storage,
    memory: { listTraceMemoryCandidates: async () => [] },
    memoryProposalsEnabled: async () => false,
    improvement: { listCuratorReviewItems: async () => ({ generatedAt: "now", items: [] }) },
    durable: {
      listRunHistory: async () => ({ items: [] }),
      listDeadLetters: async () => [],
      getRunsByIds: async () => new Map(),
    },
    runtimeHealth: {
      getDatabaseHealthSnapshot: async () => ({ configured: true, reachable: true, issues: [] }),
      getDaemonStatus: async () => ({ running: true, diagnostics: [] }),
      inspectLatestBackupTrust: async () => undefined,
    },
  } as unknown as InboxProjectionDependencies);
  const approvalItems = async (workspaceId: string): Promise<OperatorInboxItem[]> =>
    (await inbox.getProjection(workspaceId)).items.filter((item) => item.kind === "approval");
  const requestAccess = () =>
    createDeviceAccessRequest(
      deps,
      { deviceLabel: "Pixel 8", deviceType: "mobile", platform: "Android" },
      { requestedIp: "127.0.0.1", correlationId: "corr-phone", traceId: "trace-phone" },
    );
  return { db, deps, approvals, approvalItems, requestAccess };
}

describe("device access approvals in the Inbox", () => {
  it("lists a phone's request in every workspace, with the wait-run linkage the lifecycle adds", async () => {
    const gateway = createGateway();
    try {
      const request = await gateway.requestAccess();
      const stored = await gateway.approvals.getApproval(request.approvalId);
      // The linkage that hid it: request ids and a wait run, and no workspace.
      expect(stored.linkage).toEqual({
        correlationId: "corr-phone",
        traceId: "trace-phone",
        durableRunId: gateway.db.approvalWaitRuns.getRunId(request.approvalId),
      });
      expect(stored.linkage?.durableRunId).toBeTruthy();
      expect(stored).toMatchObject({ kind: DEVICE_ACCESS_APPROVAL_KIND, riskLevel: "danger", status: "pending" });

      for (const workspaceId of WORKSPACES) {
        const items = await gateway.approvalItems(workspaceId);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          title: "Allow new device access",
          summary: "“Pixel 8” (phone, Android) is asking to connect. Applies to every workspace.",
          riskLevel: "danger",
          source: { workspaceId, approvalId: request.approvalId, installWide: true },
        });
      }
    } finally {
      gateway.db.close();
    }
  });

  it("carries the request's own ten-minute deadline", async () => {
    const gateway = createGateway();
    try {
      const request = await gateway.requestAccess();
      const stored = await gateway.approvals.getApproval(request.approvalId);
      const persistedRequest = await getAuthDeviceRequestById(gateway.deps, request.requestId);

      expect(stored.expiresAt).toBe(request.expiresAt);
      expect(persistedRequest).toMatchObject({
        createdAt: new Date(Date.parse(request.expiresAt) - DEVICE_ACCESS_REQUEST_TTL_MS).toISOString(),
        expiresAt: request.expiresAt,
      });
    } finally {
      gateway.db.close();
    }
  });

  it("gives the phone its token once the operator approves, and leaves the Inbox", async () => {
    const gateway = createGateway();
    try {
      const request = await gateway.requestAccess();
      const poll = () => getDeviceAccessRequestStatus(gateway.deps, request.requestId, request.requestSecret);
      expect(await poll()).toMatchObject({ status: "pending" });
      const [item] = await gateway.approvalItems("workspace-b");

      const result = await gateway.approvals.resolveApproval(item!.source.approvalId!, {
        decision: "approve",
        resolvedBy: "operator:test",
      });

      expect(result.approval.status).toBe("approved");
      const approved = await poll();
      expect(approved.status).toBe("approved");
      expect(approved.deviceToken).toEqual(expect.any(String));
      for (const workspaceId of WORKSPACES) expect(await gateway.approvalItems(workspaceId)).toEqual([]);
    } finally {
      gateway.db.close();
    }
  });

  it("tells the phone it was rejected, with no token", async () => {
    const gateway = createGateway();
    try {
      const request = await gateway.requestAccess();
      const [item] = await gateway.approvalItems("default");

      const result = await gateway.approvals.resolveApproval(item!.source.approvalId!, {
        decision: "reject",
        resolvedBy: "operator:test",
      });

      expect(result.approval.status).toBe("rejected");
      const rejected = await getDeviceAccessRequestStatus(gateway.deps, request.requestId, request.requestSecret);
      expect(rejected.status).toBe("rejected");
      expect(rejected.deviceToken).toBeUndefined();
      expect(await gateway.approvalItems("default")).toEqual([]);
    } finally {
      gateway.db.close();
    }
  });

  it("lists a tool approval that names no workspace in one Inbox, not in every one", async () => {
    const gateway = createGateway();
    try {
      const tool = await gateway.approvals.createApproval({
        kind: "fs.write",
        riskLevel: "danger",
        payload: { path: "notes/loose.md" },
        preview: { toolName: "fs.write", path: "notes/loose.md" },
      });
      expect(tool.linkage).toMatchObject({ durableRunId: expect.any(String), workspaceId: "default" });
      expect(await gateway.approvalItems("default")).toEqual([
        expect.objectContaining({ source: expect.objectContaining({ approvalId: tool.approvalId }) }),
      ]);
      expect((await gateway.approvalItems("default"))[0]!.source.installWide).toBeUndefined();
      expect(await gateway.approvalItems("workspace-b")).toEqual([]);
    } finally {
      gateway.db.close();
    }
  });
});
