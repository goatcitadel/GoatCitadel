import { describe, expect, it, vi } from "vitest";
import { NotFoundError, RUNTIME_REPAIR_AUDIT_STREAM, type DurableRunRecord } from "@goatcitadel/contracts";
import {
  RUNTIME_REPAIR_SWEEP_BOOT_DELAY_MS,
  RUNTIME_REPAIR_SWEEP_INTERVAL_MS,
  createRuntimeRepairActionPort,
  createRuntimeRepairAuditPort,
  createRuntimeRepairReadPort,
  createRuntimeRepairsRuntime,
  type RuntimeRepairStorageView,
} from "./runtime-repair-composition.js";

function storage(overrides: Partial<RuntimeRepairStorageView["approvals"]> = {}): RuntimeRepairStorageView {
  return {
    durableRuns: {
      listRunIdsByStatus: vi.fn(() => ["run-1"]),
      getRunsByIds: vi.fn(() => new Map()),
      listUnresolvedDeadLetters: vi.fn(() => []),
      listFailedRunsByErrorPrefix: vi.fn(() => []),
      getRun: vi.fn(() => {
        throw new NotFoundError({ entity: "Durable run", id: "run-1" });
      }),
      getDeadLetterById: vi.fn(() => {
        throw new NotFoundError({ entity: "Durable dead letter", id: "dead-1" });
      }),
    },
    durableRunEvents: {
      countByRunAndType: vi.fn(() => 2),
    },
    approvals: {
      get: vi.fn(() => {
        throw new NotFoundError({ entity: "Approval", id: "approval-1" });
      }),
      list: vi.fn(() => []),
      listExpiredPending: vi.fn(() => []),
      ...overrides,
    },
    audit: {
      append: vi.fn(async () => undefined),
      listRecent: vi.fn(async () => []),
    },
  };
}

describe("runtime repair action port", () => {
  const recoverDeadLetter = vi.fn(async () => ({}) as never);

  it("keeps a hardened installation detect-only whatever the flag says", async () => {
    const isFeatureEnabled = vi.fn(async () => true);
    const actions = createRuntimeRepairActionPort({
      storage: storage(),
      isFeatureEnabled,
      deploymentProfile: () => "remote_hardened",
      recoverDeadLetter,
    });
    await expect(actions.automaticRepairGate()).resolves.toEqual({ allowed: false, blockedBy: "remote_hardened" });
    expect(isFeatureEnabled).not.toHaveBeenCalled();
  });

  it("follows the flag on other profiles, reading it on every call", async () => {
    let enabled = false;
    const actions = createRuntimeRepairActionPort({
      storage: storage(),
      isFeatureEnabled: async (flag) => flag === "runtimeRepairSweepV1Enabled" && enabled,
      deploymentProfile: () => "trusted_local",
      recoverDeadLetter,
    });
    await expect(actions.automaticRepairGate()).resolves.toEqual({ allowed: false, blockedBy: "flag_off" });
    enabled = true;
    await expect(actions.automaticRepairGate()).resolves.toEqual({ allowed: true });
  });

  it("reads missing records as null, counts the run's whole recovery history, and recovers through the owner", async () => {
    const view = storage();
    const actions = createRuntimeRepairActionPort({
      storage: view,
      isFeatureEnabled: async () => true,
      deploymentProfile: () => "local_dev",
      recoverDeadLetter,
    });
    await expect(actions.getRun("run-1")).resolves.toBeNull();
    await expect(actions.getDeadLetter("dead-1")).resolves.toBeNull();
    await expect(actions.countDeadLetterRecoveries("run-1")).resolves.toBe(2);
    expect(view.durableRunEvents.countByRunAndType).toHaveBeenCalledWith("run-1", "dead_letter_recovered");
    await actions.recoverDeadLetter("dead-1", "system:repair-sweep", 4);
    expect(recoverDeadLetter).toHaveBeenCalledWith("dead-1", "system:repair-sweep", 4);
  });

  it("passes other read failures through", async () => {
    const view = storage();
    view.durableRuns.getRun = vi.fn(() => {
      throw new Error("database unavailable");
    });
    const actions = createRuntimeRepairActionPort({
      storage: view,
      isFeatureEnabled: async () => true,
      deploymentProfile: () => "local_dev",
      recoverDeadLetter,
    });
    await expect(actions.getRun("run-1")).rejects.toThrow("database unavailable");
  });
});

describe("runtime repair composition", () => {
  it("reports a missing approval as null", async () => {
    await expect(createRuntimeRepairReadPort(storage()).getApproval("approval-1")).resolves.toBeNull();
  });

  it("passes any other approval read failure through, so the sweep marks the source unreadable", async () => {
    const failing = storage({
      get: vi.fn(() => {
        throw new Error("database unavailable");
      }),
    });
    await expect(createRuntimeRepairReadPort(failing).getApproval("approval-1")).rejects.toThrow(
      "database unavailable",
    );
  });

  it("adds which Inbox lists each unresolved stopped run, by the run's workspace", async () => {
    const view = storage();
    const letter = (deadLetterId: string, runId: string, resolvedAt?: string) => ({
      deadLetterId,
      runId,
      reason: "x",
      payload: {},
      createdAt: "2026-11-28T12:00:00.000Z",
      ...(resolvedAt ? { resolvedAt } : {}),
    });
    view.durableRuns.listUnresolvedDeadLetters = vi.fn(() => [
      letter("dead-1", "run-1"),
      letter("dead-2", "run-2"),
      letter("dead-3", "run-3", "2026-11-28T12:01:00.000Z"),
      letter("dead-4", "run-4"),
    ]);
    view.durableRuns.getRunsByIds = vi.fn(
      () =>
        new Map([
          ["run-1", { runId: "run-1", payload: { workspaceId: "one" } } as unknown as DurableRunRecord],
          [
            "run-4",
            {
              runId: "run-4",
              payload: { workspaceId: "one" },
              metadata: { workspaceId: "two" },
            } as unknown as DurableRunRecord,
          ],
        ]),
    );
    const listed = await createRuntimeRepairReadPort(view).listDeadLetters(10);
    expect(listed.map((entry) => [entry.deadLetterId, entry.inboxWorkspaceId])).toEqual([
      ["dead-1", "one"],
      // A run that is gone is listed by no Inbox.
      ["dead-2", null],
      // A resolved dead letter is left as it is.
      ["dead-3", undefined],
      // Nor is a run whose payload and metadata name different workspaces (the Inbox's own rule).
      ["dead-4", null],
    ]);
    expect(view.durableRuns.getRunsByIds).toHaveBeenCalledWith(["run-1", "run-2", "run-4"]);
  });

  it("still returns stopped runs when their workspaces cannot be read, just without the Inbox", async () => {
    const view = storage();
    view.durableRuns.listUnresolvedDeadLetters = vi.fn(() => [
      { deadLetterId: "dead-1", runId: "run-1", reason: "x", payload: {}, createdAt: "2026-11-28T12:00:00.000Z" },
    ]);
    view.durableRuns.getRunsByIds = vi.fn(() => {
      throw new Error("database unavailable");
    });
    const [entry] = await createRuntimeRepairReadPort(view).listDeadLetters(10);
    expect(entry).toMatchObject({ deadLetterId: "dead-1" });
    expect(entry).not.toHaveProperty("inboxWorkspaceId");
  });

  it("reads only waiting runs and only pending approvals", async () => {
    const view = storage();
    const reads = createRuntimeRepairReadPort(view);
    await reads.listWaitingRunIds(10);
    await reads.listPendingApprovals(20);
    expect(view.durableRuns.listRunIdsByStatus).toHaveBeenCalledWith("waiting", 10);
    expect(view.approvals.list).toHaveBeenCalledWith("pending", 20);
  });

  it("throttles maintenance-tick calls to the sweep cadence, starting after the boot delay", async () => {
    const view = storage();
    let nowMs = 1_000_000;
    const runAdmitted = vi.fn(async (_label: string, work: () => Promise<void>) => await work());
    const runtime = createRuntimeRepairsRuntime({ storage: view, runAdmitted, now: () => nowMs });

    await runtime.runIfDue();
    expect(runAdmitted).not.toHaveBeenCalled();

    nowMs += RUNTIME_REPAIR_SWEEP_BOOT_DELAY_MS;
    await runtime.runIfDue();
    await runtime.runIfDue();
    expect(runAdmitted).toHaveBeenCalledTimes(1);
    expect(runAdmitted).toHaveBeenCalledWith("runtime-repair-sweep", expect.any(Function));
    expect((await runtime.snapshot()).ready).toBe(true);

    nowMs += RUNTIME_REPAIR_SWEEP_INTERVAL_MS;
    await runtime.runIfDue();
    expect(runAdmitted).toHaveBeenCalledTimes(2);
  });

  it("stays not-ready when this Gateway is not admitted to cron work", async () => {
    let nowMs = 0;
    const runtime = createRuntimeRepairsRuntime({
      storage: storage(),
      runAdmitted: vi.fn(async () => undefined),
      now: () => nowMs,
    });
    nowMs += RUNTIME_REPAIR_SWEEP_BOOT_DELAY_MS;
    await runtime.runIfDue();
    expect((await runtime.snapshot()).ready).toBe(false);
  });

  it("never throws into the maintenance tick", async () => {
    let nowMs = 0;
    const runtime = createRuntimeRepairsRuntime({
      storage: storage(),
      runAdmitted: vi.fn(async () => {
        throw new Error("admission failed");
      }),
      now: () => nowMs,
    });
    nowMs += RUNTIME_REPAIR_SWEEP_BOOT_DELAY_MS;
    await expect(runtime.runIfDue()).resolves.toBeUndefined();
  });

  it("writes and reads only the runtime repair audit stream", async () => {
    const view = storage();
    const audit = createRuntimeRepairAuditPort(view);
    await audit.append({ event: "finding_observed" });
    await audit.listRecent(5);
    expect(view.audit.append).toHaveBeenCalledWith(RUNTIME_REPAIR_AUDIT_STREAM, { event: "finding_observed" });
    expect(view.audit.listRecent).toHaveBeenCalledWith(RUNTIME_REPAIR_AUDIT_STREAM, 5);
  });
});
