import type { ApprovalEffectRecord, ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import { ToolPolicyEngine } from "@goatcitadel/policy-engine";
import { createSqliteAsyncStorage, type Storage } from "@goatcitadel/storage";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApprovalEffectsService } from "./approval-resolution-effects-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import type { ServiceContext } from "./service-context.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const policy: ToolPolicyConfig = {
  tools: { allow: ["*"], deny: [], approvalMode: "approve_risky" },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: [],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};

type Worker = { drainPendingEffects(): Promise<void>; stopWorker(): void };

/** An operator-approved errand whose effect is ready to claim, as Chat leaves it after the approval. */
function approvedErrand(storage: Storage) {
  const request = {
    toolName: "browser.errand",
    args: { goal: "Compare prices for a desk lamp", scope: "read_only" },
    agentId: "assistant",
    sessionId: "session-1",
  };
  const approval = storage.approvals.create({
    kind: "browser.errand",
    riskLevel: "caution",
    payload: request.args,
    preview: {},
  });
  storage.pendingApprovalActions.upsertPending({
    approvalId: approval.approvalId,
    actionType: "tool.invoke",
    request,
  });
  storage.approvals.resolve(approval.approvalId, { decision: "approve", resolvedBy: "operator" });
  storage.approvalEvents.append({
    approvalId: approval.approvalId,
    eventType: "resolved",
    actorId: "operator",
    payload: { decision: "approve", outcome: "approved" },
  });
  const effect = storage.approvalEffects.upsert({
    approvalId: approval.approvalId,
    effectKind: "pending_action_execute",
    targetKind: "pending_action",
    targetId: approval.approvalId,
    payload: { actionType: "tool.invoke" },
  });
  return { approvalId: approval.approvalId, effectId: effect.effectId };
}

function worker(storage: Storage, runBrowserErrand: (request: ToolInvokeRequest) => Promise<Record<string, unknown>>) {
  const asyncStorage = createSqliteAsyncStorage(storage);
  const engine = new ToolPolicyEngine(policy, asyncStorage, undefined, { runBrowserErrand });
  return new ApprovalEffectsService({ storage: asyncStorage, publishRealtime: vi.fn() } as unknown as ServiceContext, {
    backgroundTasks: new Set<Promise<void>>(),
    wakeDurableRun: vi.fn(),
    requestRunProcessing: vi.fn(),
    findProactiveDurableRunIdsForApproval: vi.fn(async () => []),
    executeCodeModePendingApproval: vi.fn(),
    executeApprovedPendingAction: (approvalId, signal) =>
      engine.executeApprovedAction(approvalId, signal, { deferResolution: true }),
    enqueueAfterHooks: vi.fn(),
    resolveApprovalHookWorkspaceId: vi.fn(async () => "workspace-1"),
  }) as unknown as Worker & Record<string, unknown>;
}

const leaseSeconds = (effect: ApprovalEffectRecord) => (Date.parse(effect.leaseExpiresAt!) - Date.now()) / 1000;

describe("an approved browser errand whose worker disappears", () => {
  it("is never run twice, and its approval still settles", async () => {
    const storage = storages.open();
    const { approvalId, effectId } = approvedErrand(storage);
    const started = Promise.withResolvers<void>();
    const abandoned = Promise.withResolvers<Record<string, unknown>>();
    const errand = vi.fn(() => {
      started.resolve();
      return abandoned.promise;
    });
    const first = worker(storage, errand);
    const firstRun = first.drainPendingEffects();
    await started.promise;

    // Longer than the 15 seconds other approved actions get, so a stalled event loop does not lose a running errand.
    const running = storage.approvalEffects.get(effectId);
    expect(running.status).toBe("running");
    expect(leaseSeconds(running)).toBeGreaterThan(45);
    expect(leaseSeconds(running)).toBeLessThanOrEqual(61);

    // The first Gateway is gone. Nothing renews the lease, so it runs out.
    storage.db
      .prepare("UPDATE approval_effects SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE effect_id = ?")
      .run(effectId);
    const second = vi.fn(async () => ({ outcome: "done" }));
    await worker(storage, second).drainPendingEffects();

    expect(errand).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    // Settled, not waiting: the effect has nothing left to claim and the action is recorded as failed, with the reason.
    const settled = storage.approvalEffects.get(effectId);
    expect(settled.status).toBe("completed");
    expect(settled.leaseExpiresAt).toBeUndefined();
    const action = storage.pendingApprovalActions.get(approvalId);
    expect(action.resolutionStatus).toBe("failed");
    expect(JSON.stringify(action.result)).toContain("This approval may already have run. Check the result before");

    // A first worker that was only slow must not overwrite that outcome when it comes back.
    abandoned.resolve({ outcome: "done", summary: "Late" });
    await firstRun;
    expect(storage.approvalEffects.get(effectId)).toEqual(settled);
    expect(storage.pendingApprovalActions.get(approvalId)).toEqual(action);
  }, 30_000);
});

describe("settling a claimed approval effect", () => {
  it("lets an errand that a shutdown overtook say so itself, instead of failing its approval", async () => {
    const storage = storages.open();
    const { approvalId, effectId } = approvedErrand(storage);
    const service = worker(storage, async ({ signal }) => ({ outcome: signal?.aborted ? "stopped" : "done" }));
    const actions = storage.pendingApprovalActions;
    const find = actions.find.bind(actions);
    vi.spyOn(actions, "find").mockImplementationOnce((id) => {
      service.stopWorker();
      return find(id);
    });

    await service.drainPendingEffects();

    expect(storage.approvalEffects.get(effectId).status).toBe("completed");
    expect(storage.pendingApprovalActions.get(approvalId)).toMatchObject({
      resolutionStatus: "executed",
      result: { result: { outcome: "stopped" } },
    });
  }, 30_000);

  it("leaves a retry that the attempt already scheduled in place when the attempt then fails", async () => {
    const storage = storages.open();
    const { effectId } = approvedErrand(storage);
    const service = worker(storage, vi.fn());
    const workerId = service.workerId as string;
    service.executeClaimedEffect = async () => {
      const claim = storage.approvalEffects.get(effectId);
      storage.approvalEffects.deferEffectForRetry(effectId, workerId, claim.version, {
        lastError: "Waiting for the chat turn",
        result: { deliveryState: "retry_scheduled" },
        retryAt: new Date(Date.now() + 30_000).toISOString(),
      });
      throw new Error("Notification failed after the retry was scheduled");
    };

    await service.drainPendingEffects();

    expect(storage.approvalEffects.get(effectId)).toMatchObject({
      status: "running",
      lastError: "Waiting for the chat turn",
      result: { deliveryState: "retry_scheduled" },
    });
  }, 30_000);
});
