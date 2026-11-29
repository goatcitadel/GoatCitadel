import { describe, expect, it, vi } from "vitest";
import {
  RUNTIME_REPAIR_ACTOR_ID,
  type DurableDeadLetterRecord,
  type DurableRunRecord,
  type RuntimeRepairFinding,
} from "@goatcitadel/contracts";
import {
  RuntimeRepairRecipeRunner,
  decideDeadLetterRecovery,
  type RuntimeRepairActionPort,
  type RuntimeRepairGate,
} from "./runtime-repair-recipes.js";
import { RUNTIME_REPAIR_DEFAULT_SETTINGS, resolveRuntimeRepairSettings } from "./runtime-repair-settings.js";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const minutesAgo = (minutes: number, from = NOW) => new Date(from - minutes * 60_000).toISOString();
const settings = RUNTIME_REPAIR_DEFAULT_SETTINGS;

function deadLetter(overrides: Partial<DurableDeadLetterRecord> = {}): DurableDeadLetterRecord {
  return {
    deadLetterId: "dead-1",
    runId: "run-1",
    reason: "retry_exhausted: provider returned HTTP 429 Too Many Requests",
    payload: {},
    createdAt: minutesAgo(10),
    ...overrides,
  };
}

function run(overrides: Partial<DurableRunRecord> = {}): DurableRunRecord {
  return {
    runId: "run-1",
    workflowKey: "chat.turn.execute",
    status: "dead_lettered",
    attemptCount: 3,
    maxAttempts: 3,
    version: 7,
    payload: {},
    createdAt: minutesAgo(30),
    updatedAt: minutesAgo(10),
    ...overrides,
  };
}

function finding(overrides: Partial<RuntimeRepairFinding> = {}): RuntimeRepairFinding {
  return {
    findingId: "finding-1",
    detectorId: "durable.dead-letter",
    detectorVersion: 2,
    fingerprint: "durable.dead-letter|runId=run-1|deadLetterId=dead-1",
    subject: { runId: "run-1", deadLetterId: "dead-1" },
    summary: "A run stopped for good after a temporary failure.",
    proposedTier: "automatic",
    facts: { transient: true },
    state: "observed",
    firstSeenAt: minutesAgo(5),
    lastSeenAt: minutesAgo(5),
    seenCount: 1,
    ...overrides,
  };
}

/** A fake durable owner: recovering resolves the dead letter and queues the run, like the real one. */
class FakeOwner implements RuntimeRepairActionPort {
  public gate: RuntimeRepairGate = { allowed: true };
  public deadLetters = new Map<string, DurableDeadLetterRecord>([["dead-1", deadLetter()]]);
  public runs = new Map<string, DurableRunRecord>([["run-1", run()]]);
  public recoveries = new Map<string, number>();
  public recoverError: Error | undefined;
  public commitDespiteError = false;
  /** Runs between the recipe's precondition reads and the owner call, to stage a race. */
  public beforeRecover: (() => void) | undefined;
  public readonly recoverCalls: Array<[string, string]> = [];
  public readonly recoverVersions: number[] = [];

  public automaticRepairGate = async () => this.gate;
  public getDeadLetter = async (id: string) => this.deadLetters.get(id) ?? null;
  public getRun = async (id: string) => this.runs.get(id) ?? null;
  public countDeadLetterRecoveries = async (id: string) => this.recoveries.get(id) ?? 0;
  public recoverDeadLetter = async (deadLetterId: string, actorId: string, expectedRunVersion: number) => {
    this.beforeRecover?.();
    this.recoverCalls.push([deadLetterId, actorId]);
    this.recoverVersions.push(expectedRunVersion);
    const entry = this.deadLetters.get(deadLetterId)!;
    const current = this.runs.get(entry.runId)!;
    // Like the owner: refuse a run that changed since the caller checked it.
    if (current.version !== expectedRunVersion) throw new Error("Durable run changed since it was checked");
    if (this.recoverError && !this.commitDespiteError) throw this.recoverError;
    // Like the owner: refuse unless still dead-lettered and unresolved.
    if (entry.resolvedAt || current.status !== "dead_lettered") throw new Error("cannot be recovered");
    this.deadLetters.set(deadLetterId, { ...entry, resolvedAt: new Date(NOW).toISOString() });
    const next = { ...current, status: "queued" as const, version: current.version + 1 };
    this.runs.set(entry.runId, next);
    this.recoveries.set(entry.runId, (this.recoveries.get(entry.runId) ?? 0) + 1);
    if (this.recoverError) throw this.recoverError;
    return next;
  };
}

function harness(owner = new FakeOwner(), clock = { now: NOW }) {
  const records: Record<string, unknown>[] = [];
  const audit = { append: vi.fn(async (payload: Record<string, unknown>) => void records.push(payload)) };
  const runner = new RuntimeRepairRecipeRunner({ actions: owner, audit, now: () => clock.now });
  return { owner, audit, records, runner, clock };
}

describe("decideDeadLetterRecovery", () => {
  const base = { deadLetter: deadLetter(), run: run(), recoveries: 0, settings, nowMs: NOW };

  it("recovers a recent, temporary failure of an eligible workflow", () => {
    expect(decideDeadLetterRecovery(base)).toEqual({ kind: "recover" });
  });

  it.each([
    ["the dead letter is gone", { deadLetter: null }],
    ["the dead letter was resolved", { deadLetter: deadLetter({ resolvedAt: minutesAgo(1) }) }],
    ["the run is gone", { run: null }],
    ["the run already left dead_lettered", { run: run({ status: "queued" }) }],
    ["the run belongs to another dead letter", { run: run({ runId: "run-2" }) }],
  ])("treats it as drifted when %s", (_label, overrides) => {
    expect(decideDeadLetterRecovery({ ...base, ...overrides })).toEqual({ kind: "drifted" });
  });

  it.each([
    [
      "a failure that is not temporary",
      { deadLetter: deadLetter({ reason: "payload failed validation" }) },
      "doesn't look temporary",
    ],
    ["a workflow off the list", { run: run({ workflowKey: "connector.delivery" }) }, "never retried automatically"],
    [
      "a run that stopped too long ago",
      { deadLetter: deadLetter({ createdAt: minutesAgo(25 * 60) }), run: run({ updatedAt: minutesAgo(25 * 60) }) },
      "more than 24 hours",
    ],
    ["a run already recovered once", { recoveries: 1 }, "already recovered once"],
  ])("leaves %s to the operator", (_label, overrides, text) => {
    const decision = decideDeadLetterRecovery({ ...base, ...overrides });
    expect(decision.kind).toBe("not_eligible");
    expect(decision.kind === "not_eligible" && decision.detail).toContain(text);
  });

  it("dates a repeat failure by the run, since storage keeps the dead letter's first creation time", () => {
    expect(
      decideDeadLetterRecovery({ ...base, deadLetter: deadLetter({ createdAt: minutesAgo(30 * 60) }), run: run() }),
    ).toEqual({ kind: "recover" });
  });

  it("honours a narrower workflow list and a higher per-run budget from settings", () => {
    const narrowed = resolveRuntimeRepairSettings({ automaticRecovery: { workflows: ["curator.tick"], maxPerRun: 2 } });
    expect(decideDeadLetterRecovery({ ...base, settings: narrowed.settings }).kind).toBe("not_eligible");
    expect(
      decideDeadLetterRecovery({
        ...base,
        run: run({ workflowKey: "curator.tick" }),
        recoveries: 1,
        settings: narrowed.settings,
      }),
    ).toEqual({ kind: "recover" });
  });
});

describe("RuntimeRepairRecipeRunner", () => {
  it("recovers through the owner as the repair sweep, records before acting, and verifies", async () => {
    const { owner, records, runner } = harness();
    const order: string[] = [];
    const originalRecover = owner.recoverDeadLetter;
    owner.recoverDeadLetter = async (...args) => {
      order.push(`recover:${records.length}`);
      return await originalRecover(...args);
    };
    const updates = await runner.run([finding()], settings);

    expect(owner.recoverCalls).toEqual([["dead-1", RUNTIME_REPAIR_ACTOR_ID]]);
    // The owner is held to the version the recipe checked.
    expect(owner.recoverVersions).toEqual([7]);
    // The start record was already written when the owner was called.
    expect(order).toEqual(["recover:1"]);
    expect(records.map((record) => record.event)).toEqual(["repair_started", "repair_finished"]);
    expect(records[0]).toMatchObject({
      recipeId: "durable.dead-letter.recover-once",
      actorId: RUNTIME_REPAIR_ACTOR_ID,
      subject: { deadLetterId: "dead-1", runId: "run-1" },
      checked: { runStatus: "dead_lettered", runVersion: 7, workflowKey: "chat.turn.execute", recoveries: 0 },
    });
    expect(records[1]).toMatchObject({ outcome: "succeeded", state: "repaired", verify: { runStatus: "queued" } });
    expect(updates.get(finding().fingerprint)).toMatchObject({
      state: "repaired",
      repair: { outcome: "succeeded", detail: "Retried once automatically. The run is queued to run again." },
    });
  });

  it("does nothing while the flag is off or the profile is hardened, and says why", async () => {
    for (const blockedBy of ["flag_off", "remote_hardened"] as const) {
      const { owner, records, runner } = harness();
      owner.gate = { allowed: false, blockedBy };
      expect((await runner.run([finding()], settings)).size).toBe(0);
      expect(owner.recoverCalls).toEqual([]);
      expect(records).toEqual([]);
      expect(runner.status(settings)).toMatchObject({ enabled: false, blockedBy });
    }
  });

  it("stops once the flag is switched off, on the next tick", async () => {
    const owner = new FakeOwner();
    owner.deadLetters.set("dead-2", deadLetter({ deadLetterId: "dead-2", runId: "run-2" }));
    owner.runs.set("run-2", run({ runId: "run-2" }));
    const { runner } = harness(owner);
    await runner.run([finding()], settings);
    owner.gate = { allowed: false, blockedBy: "flag_off" };
    const second = finding({
      findingId: "finding-2",
      fingerprint: "fp-2",
      subject: { runId: "run-2", deadLetterId: "dead-2" },
    });
    await runner.run([second], settings);
    expect(owner.recoverCalls.map(([id]) => id)).toEqual(["dead-1"]);
  });

  it("skips findings it does not handle", async () => {
    const { owner, runner } = harness();
    await runner.run(
      [
        finding({ proposedTier: "proposed" }),
        finding({ state: "manual_required" }),
        finding({ state: "repaired" }),
        finding({ detectorId: "durable.reclaim-exhausted" }),
        finding({ subject: { runId: "run-1" } }),
      ],
      settings,
    );
    expect(owner.recoverCalls).toEqual([]);
  });

  it("does nothing when the owner state drifted since detection", async () => {
    const { owner, records, runner } = harness();
    owner.deadLetters.set("dead-1", deadLetter({ resolvedAt: minutesAgo(1) }));
    expect((await runner.run([finding()], settings)).size).toBe(0);
    expect(owner.recoverCalls).toEqual([]);
    expect(records).toEqual([]);
  });

  it("marks an ineligible run as needing the operator, once, without acting", async () => {
    const { owner, records, runner } = harness();
    owner.recoveries.set("run-1", 1);
    const updates = await runner.run([finding()], settings);
    expect(owner.recoverCalls).toEqual([]);
    expect(records.map((record) => record.event)).toEqual(["repair_finished"]);
    expect(records[0]).toMatchObject({ outcome: "not_eligible", state: "manual_required" });
    expect(updates.get(finding().fingerprint)?.state).toBe("manual_required");
    // An ineligible decision is not an attempt and does not use the hourly budget.
    expect(runner.status(settings).attemptsLastHour).toBe(0);
  });

  it("never recovers the same run twice, even after a restart", async () => {
    const owner = new FakeOwner();
    const first = harness(owner);
    await first.runner.run([finding()], settings);
    // The run fails again: a new dead letter for the same run.
    owner.deadLetters.set("dead-2", deadLetter({ deadLetterId: "dead-2" }));
    owner.runs.set("run-1", run({ version: 9 }));
    const restarted = harness(owner);
    const again = finding({
      findingId: "finding-2",
      fingerprint: "fp-2",
      subject: { runId: "run-1", deadLetterId: "dead-2" },
    });
    const updates = await restarted.runner.run([again], settings);
    expect(owner.recoverCalls.map(([id]) => id)).toEqual(["dead-1"]);
    expect(updates.get("fp-2")).toMatchObject({
      state: "manual_required",
      repair: { outcome: "not_eligible", detail: "This run was already recovered once, so another try needs you." },
    });
  });

  it("acts once when two ticks race on the same finding", async () => {
    const owner = new FakeOwner();
    const one = harness(owner);
    const two = harness(owner);
    const results = await Promise.all([one.runner.run([finding()], settings), two.runner.run([finding()], settings)]);
    // Both may reach the owner, but only one recovery commits: the owner refuses a run that already left
    // dead_lettered. Each runner then verifies from the owner, so both truthfully report the run as recovered.
    expect(owner.recoveries.get("run-1")).toBe(1);
    expect(results.map((map) => map.get(finding().fingerprint)?.state)).toEqual(["repaired", "repaired"]);
  });

  it("cannot recover a run twice when it was recovered and failed again after the recipe checked it", async () => {
    const { owner, runner } = harness();
    owner.beforeRecover = () => {
      // In the gap: the operator recovers the run (version 8), and it dead-letters again (version 9) with a failure
      // that is not temporary. Storage reuses the dead-letter row and id.
      owner.beforeRecover = undefined;
      owner.recoveries.set("run-1", 1);
      owner.runs.set("run-1", run({ version: 9 }));
      owner.deadLetters.set("dead-1", deadLetter({ reason: "payload failed validation" }));
    };
    const updates = await runner.run([finding()], settings);
    // The owner refused the stale decision, so only the operator's recovery happened.
    expect(owner.recoveries.get("run-1")).toBe(1);
    expect(owner.runs.get("run-1")?.status).toBe("dead_lettered");
    expect(updates.get(finding().fingerprint)).toMatchObject({
      state: "manual_required",
      repair: { outcome: "failed", detail: expect.stringContaining("changed since it was checked") },
    });
  });

  it("does not act when the start cannot be recorded", async () => {
    const owner = new FakeOwner();
    const audit = { append: vi.fn(async () => Promise.reject(new Error("disk full"))) };
    const onError = vi.fn();
    const runner = new RuntimeRepairRecipeRunner({ actions: owner, audit, now: () => NOW, onError });
    expect((await runner.run([finding()], settings)).size).toBe(0);
    expect(owner.recoverCalls).toEqual([]);
    expect(onError).toHaveBeenCalledWith(
      "runtime repair sweep could not record a repair before starting it",
      expect.any(Error),
    );
  });

  it("reports a refused recovery as failed, with a redacted, bounded reason", async () => {
    const { owner, records, runner } = harness();
    owner.recoverError = new Error(
      `Durable run cannot be safely recovered. token=sk-live-${"a".repeat(40)} ${"x".repeat(400)}`,
    );
    const updates = await runner.run([finding()], settings);
    const update = updates.get(finding().fingerprint)!;
    expect(update.state).toBe("manual_required");
    expect(update.repair.outcome).toBe("failed");
    expect(update.repair.detail).toMatch(
      /^The automatic retry didn't go through: Durable run cannot be safely recovered\./,
    );
    expect(update.repair.detail).not.toContain("sk-live-");
    expect(update.repair.detail.length).toBeLessThan(260);
    expect(records.at(-1)).toMatchObject({ outcome: "failed", verify: { runStatus: "dead_lettered" } });
  });

  it("verifies from the owner even when the call threw after committing", async () => {
    const { owner, runner } = harness();
    owner.recoverError = new Error("realtime publish failed");
    owner.commitDespiteError = true;
    const updates = await runner.run([finding()], settings);
    expect(updates.get(finding().fingerprint)).toMatchObject({ state: "repaired", repair: { outcome: "succeeded" } });
  });

  it("pauses every recipe at the hourly cap, records the pause once, and resumes after the hour", async () => {
    const owner = new FakeOwner();
    const clock = { now: NOW };
    const { records, runner } = harness(owner, clock);
    const capped = resolveRuntimeRepairSettings({ automaticRecovery: { maxPerHour: 2 } }).settings;
    const findings = [1, 2, 3].map((index) => {
      owner.deadLetters.set(`dead-${index}`, deadLetter({ deadLetterId: `dead-${index}`, runId: `run-${index}` }));
      owner.runs.set(`run-${index}`, run({ runId: `run-${index}` }));
      return finding({
        findingId: `finding-${index}`,
        fingerprint: `fp-${index}`,
        subject: { runId: `run-${index}`, deadLetterId: `dead-${index}` },
      });
    });
    await runner.run(findings, capped);
    expect(owner.recoverCalls.map(([id]) => id)).toEqual(["dead-1", "dead-2"]);
    expect(runner.status(capped)).toMatchObject({
      enabled: false,
      blockedBy: "hourly_cap",
      attemptsLastHour: 2,
      pausedUntil: new Date(NOW + 60 * 60_000).toISOString(),
    });
    await runner.run([findings[2]!], capped);
    expect(records.filter((record) => record.event === "automatic_repairs_paused")).toHaveLength(1);

    clock.now = NOW + 61 * 60_000;
    owner.deadLetters.set(
      "dead-3",
      deadLetter({ deadLetterId: "dead-3", runId: "run-3", createdAt: minutesAgo(5, clock.now) }),
    );
    await runner.run([findings[2]!], capped);
    expect(owner.recoverCalls.map(([id]) => id)).toEqual(["dead-1", "dead-2", "dead-3"]);
    expect(runner.status(capped)).toMatchObject({ enabled: true, attemptsLastHour: 1 });
  });

  it("pauses until enough starts age out when the hourly cap is lowered", async () => {
    const owner = new FakeOwner();
    const clock = { now: NOW };
    const { runner } = harness(owner, clock);
    // Five starts at minutes 0, 10, 20, 30 and 40; the cap then drops to 2 at minute 45.
    runner.rebuild(
      [0, 10, 20, 30, 40].map((minute) => ({ event: "repair_started", startedAt: minutesAgo(45 - minute) })),
    );
    const lowered = resolveRuntimeRepairSettings({ automaticRecovery: { maxPerHour: 2 } }).settings;
    await runner.run([finding()], lowered);
    expect(owner.recoverCalls).toEqual([]);
    // Below the cap only when three starts have aged out: the one at minute 30 leaves the hour at minute 90.
    expect(runner.status(lowered)).toMatchObject({
      blockedBy: "hourly_cap",
      pausedUntil: new Date(NOW + 45 * 60_000).toISOString(),
    });
  });

  it("waits a tick when the run changes between its reads, instead of mixing two failures", async () => {
    const owner = new FakeOwner();
    let reads = 0;
    const getRun = owner.getRun;
    owner.getRun = async (id: string) => {
      reads += 1;
      // The second read sees a newer generation: recovered and stopped again in between.
      if (reads === 2) owner.runs.set("run-1", run({ version: 9 }));
      return await getRun(id);
    };
    const { records, runner } = harness(owner);
    expect((await runner.run([finding()], settings)).size).toBe(0);
    expect(owner.recoverCalls).toEqual([]);
    expect(records).toEqual([]);
  });

  it("stays paused after a restart whose audit read could not reach back a full hour", async () => {
    const owner = new FakeOwner();
    const clock = { now: NOW };
    const { runner } = harness(owner, clock);
    // A full window whose oldest record is 20 minutes old: earlier starts may be missing.
    runner.rebuild([{ event: "finding_observed", observedAt: minutesAgo(20) }], { windowFull: true });
    await runner.run([finding()], settings);
    expect(owner.recoverCalls).toEqual([]);
    expect(runner.status(settings)).toMatchObject({
      enabled: false,
      blockedBy: "history_unknown",
      pausedUntil: new Date(NOW + 40 * 60_000).toISOString(),
    });
    clock.now = NOW + 41 * 60_000;
    owner.deadLetters.set("dead-1", deadLetter({ createdAt: minutesAgo(5, clock.now) }));
    await runner.run([finding()], settings);
    expect(owner.recoverCalls.map(([id]) => id)).toEqual(["dead-1"]);
    // A full window that reaches back more than an hour is trusted.
    const trusted = harness(new FakeOwner());
    trusted.runner.rebuild([{ event: "finding_observed", observedAt: minutesAgo(90) }], { windowFull: true });
    await trusted.runner.run([finding()], settings);
    expect(trusted.owner.recoverCalls).toHaveLength(1);
  });

  it("restores the hourly count from the audit history after a restart", () => {
    const { runner } = harness();
    runner.rebuild([
      { event: "repair_started", startedAt: minutesAgo(10) },
      { event: "repair_started", startedAt: minutesAgo(90) },
      { event: "finding_observed", startedAt: minutesAgo(5) },
      { event: "repair_started", startedAt: "not a date" },
    ]);
    expect(runner.status(settings).attemptsLastHour).toBe(1);
  });

  it("treats a failing gate check as off", async () => {
    const owner = new FakeOwner();
    owner.automaticRepairGate = async () => Promise.reject(new Error("settings unreadable"));
    const { runner } = harness(owner);
    expect((await runner.run([finding()], settings)).size).toBe(0);
    expect(owner.recoverCalls).toEqual([]);
    expect(runner.status(settings)).toMatchObject({ enabled: false, blockedBy: "flag_off" });
  });
});
