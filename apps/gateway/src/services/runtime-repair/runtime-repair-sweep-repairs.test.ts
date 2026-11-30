import { describe, expect, it, vi } from "vitest";
import type { DurableDeadLetterRecord, DurableRunRecord } from "@goatcitadel/contracts";
import type { RuntimeRepairActionPort, RuntimeRepairGate } from "./runtime-repair-recipes.js";
import {
  RuntimeRepairSweepService,
  type RuntimeRepairAuditPort,
  type RuntimeRepairReadPort,
} from "./runtime-repair-sweep-service.js";

const START = Date.parse("2026-11-28T12:00:00.000Z");

/** One shared world: the sweep reads it and the fake owner changes it, like real storage. */
function createWorld() {
  const deadLetters = new Map<string, DurableDeadLetterRecord>();
  const runs = new Map<string, DurableRunRecord>();
  const recoveries = new Map<string, number>();
  const events: Record<string, unknown>[] = [];
  let nowMs = START;
  let ids = 0;
  let gate: RuntimeRepairGate = { allowed: true };
  let settings: unknown;

  const addDeadLetter = (runId: string, deadLetterId: string, reason = "HTTP 429 Too Many Requests") => {
    deadLetters.set(deadLetterId, {
      deadLetterId,
      runId,
      reason,
      payload: {},
      createdAt: new Date(nowMs - 5 * 60_000).toISOString(),
    });
    runs.set(runId, {
      runId,
      workflowKey: "chat.turn.execute",
      status: "dead_lettered",
      attemptCount: 3,
      maxAttempts: 3,
      version: (runs.get(runId)?.version ?? 0) + 1,
      payload: {},
      createdAt: new Date(nowMs - 30 * 60_000).toISOString(),
      updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
    });
  };

  const reads: RuntimeRepairReadPort = {
    listWaitingRunIds: async () => [],
    getRunsByIds: async () => new Map(),
    getApproval: async () => null,
    listPendingApprovals: async () => [],
    listExpiredPendingApprovals: async () => [],
    listDeadLetters: async () => [...deadLetters.values()],
    listCrashLoopedRuns: async () => [],
  };
  const audit: RuntimeRepairAuditPort = {
    append: vi.fn(async (payload: Record<string, unknown>) => void events.push(payload)),
    listRecent: vi.fn(async (limit: number) => events.slice(-limit)),
  };
  const actions: RuntimeRepairActionPort = {
    automaticRepairGate: async () => gate,
    getDeadLetter: async (id) => deadLetters.get(id) ?? null,
    getRun: async (id) => runs.get(id) ?? null,
    countDeadLetterRecoveries: async (id) => recoveries.get(id) ?? 0,
    recoverDeadLetter: vi.fn(async (deadLetterId: string) => {
      const entry = deadLetters.get(deadLetterId)!;
      deadLetters.set(deadLetterId, { ...entry, resolvedAt: new Date(nowMs).toISOString() });
      const next = { ...runs.get(entry.runId)!, status: "queued" as const };
      runs.set(entry.runId, next);
      recoveries.set(entry.runId, (recoveries.get(entry.runId) ?? 0) + 1);
      return next;
    }),
  };
  const build = (withActions = true) =>
    new RuntimeRepairSweepService({
      reads,
      audit,
      now: () => nowMs,
      newId: () => `finding-${++ids}`,
      readSettings: () => settings,
      ...(withActions ? { actions } : {}),
    });
  return {
    deadLetters,
    runs,
    events,
    actions,
    addDeadLetter,
    build,
    setGate: (next: RuntimeRepairGate) => void (gate = next),
    setSettings: (next: unknown) => void (settings = next),
    advance: (ms: number) => void (nowMs += ms),
  };
}

describe("RuntimeRepairSweepService with automatic repairs", () => {
  it("retries a temporary dead letter once, then clears the finding on the next check", async () => {
    const world = createWorld();
    world.addDeadLetter("run-1", "dead-1");
    const sweep = world.build();

    await sweep.runTick();
    expect(world.actions.recoverDeadLetter).toHaveBeenCalledWith("dead-1", "system:repair-sweep", 1);
    let snapshot = sweep.snapshot();
    expect(snapshot.mode).toBe("automatic");
    expect(snapshot.automatic).toMatchObject({ enabled: true, attemptsLastHour: 1, maxPerHour: 5, maxPerRun: 1 });
    expect(snapshot.open).toEqual([
      expect.objectContaining({ state: "repaired", repair: expect.objectContaining({ outcome: "succeeded" }) }),
    ]);

    world.advance(5 * 60_000);
    await sweep.runTick();
    snapshot = sweep.snapshot();
    expect(snapshot.open).toEqual([]);
    expect(snapshot.recentlyCleared).toEqual([
      expect.objectContaining({ state: "cleared", repair: expect.objectContaining({ outcome: "succeeded" }) }),
    ]);
    expect(world.events.map((event) => event.event)).toEqual([
      "finding_observed",
      "repair_started",
      "repair_finished",
      "finding_cleared",
    ]);
  });

  it("leaves the second failure of the same run to the operator", async () => {
    const world = createWorld();
    world.addDeadLetter("run-1", "dead-1");
    const sweep = world.build();
    await sweep.runTick();
    world.advance(60_000);
    world.addDeadLetter("run-1", "dead-2");
    await sweep.runTick();
    expect(world.actions.recoverDeadLetter).toHaveBeenCalledTimes(1);
    expect(sweep.snapshot().open).toEqual([
      expect.objectContaining({
        subject: { deadLetterId: "dead-2", runId: "run-1" },
        state: "manual_required",
        repair: expect.objectContaining({ outcome: "not_eligible" }),
      }),
    ]);
    // A decided finding is not decided again on later ticks.
    const records = world.events.length;
    world.advance(60_000);
    await sweep.runTick();
    expect(world.events.length).toBe(records);
  });

  it("stays detect-only while automatic repairs are off, and repairs once they are switched on", async () => {
    const world = createWorld();
    world.addDeadLetter("run-1", "dead-1");
    world.setGate({ allowed: false, blockedBy: "flag_off" });
    const sweep = world.build();
    await sweep.runTick();
    expect(world.actions.recoverDeadLetter).not.toHaveBeenCalled();
    expect(sweep.snapshot()).toMatchObject({
      mode: "detect_only",
      automatic: { enabled: false, blockedBy: "flag_off" },
      open: [expect.objectContaining({ state: "observed" })],
    });

    world.setGate({ allowed: true });
    world.advance(60_000);
    await sweep.runTick();
    expect(world.actions.recoverDeadLetter).toHaveBeenCalledTimes(1);
  });

  it("without owner actions it reports detect-only and never acts", async () => {
    const world = createWorld();
    world.addDeadLetter("run-1", "dead-1");
    const sweep = world.build(false);
    await sweep.runTick();
    expect(sweep.snapshot()).toMatchObject({ mode: "detect_only", automatic: { enabled: false } });
    expect(world.actions.recoverDeadLetter).not.toHaveBeenCalled();
  });

  it("rebuilds repair state and the hourly count after a restart, without acting again", async () => {
    const world = createWorld();
    world.addDeadLetter("run-1", "dead-1");
    world.addDeadLetter("run-2", "dead-2", "payload failed validation");
    world.addDeadLetter("run-3", "dead-3");
    world.runs.set("run-3", { ...world.runs.get("run-3")!, workflowKey: "connector.delivery" });
    await world.build().runTick();

    const restarted = world.build();
    world.advance(60_000);
    await restarted.runTick();
    expect(world.actions.recoverDeadLetter).toHaveBeenCalledTimes(1);
    const snapshot = restarted.snapshot();
    const byRun = Object.fromEntries(
      [...snapshot.open, ...snapshot.recentlyCleared].map((item) => [
        item.subject.runId,
        [item.state, item.repair?.outcome],
      ]),
    );
    expect(byRun).toEqual({
      "run-1": ["cleared", "succeeded"],
      "run-2": ["observed", undefined],
      "run-3": ["manual_required", "not_eligible"],
    });
    expect(snapshot.automatic.attemptsLastHour).toBe(1);
    // The decided findings were not decided again.
    expect(world.events.filter((event) => event.event === "repair_finished")).toHaveLength(2);
  });

  it("sends a repaired run that fails again to the operator instead of retrying it again", async () => {
    const world = createWorld();
    world.addDeadLetter("run-1", "dead-1");
    const sweep = world.build();
    await sweep.runTick();
    expect(sweep.snapshot().open[0]?.state).toBe("repaired");
    // It fails again before the next check; storage reuses the run's dead-letter row and id.
    const entry = world.deadLetters.get("dead-1")!;
    world.deadLetters.set("dead-1", { ...entry, resolvedAt: undefined });
    world.runs.set("run-1", { ...world.runs.get("run-1")!, status: "dead_lettered" });
    world.advance(60_000);
    await sweep.runTick();
    expect(world.actions.recoverDeadLetter).toHaveBeenCalledTimes(1);
    expect(sweep.snapshot().open).toEqual([
      expect.objectContaining({
        state: "manual_required",
        repair: expect.objectContaining({ detail: "This run was already recovered once, so another try needs you." }),
      }),
    ]);
  });

  it("reports invalid settings and uses the defaults", async () => {
    const world = createWorld();
    world.setSettings({ automaticRecovery: { maxPerHour: 99 } });
    const sweep = world.build();
    await sweep.runTick();
    expect(sweep.snapshot()).toMatchObject({
      settingsProblems: ["automaticRecovery.maxPerHour must be a whole number from 1 to 20; using 5."],
      automatic: { maxPerHour: 5 },
    });
  });

  it("follows a narrower workflow list from settings", async () => {
    const world = createWorld();
    world.setSettings({ automaticRecovery: { workflows: ["memory.maintenance"] } });
    world.addDeadLetter("run-1", "dead-1");
    const sweep = world.build();
    await sweep.runTick();
    expect(world.actions.recoverDeadLetter).not.toHaveBeenCalled();
    expect(sweep.snapshot().open[0]).toMatchObject({
      state: "manual_required",
      repair: { detail: "Runs of this kind are never retried automatically." },
    });
  });
});
