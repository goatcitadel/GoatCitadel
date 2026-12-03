import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_EXPIRY_ACTOR_ID,
  ConflictError,
  NotFoundError,
  type LoadedSkill,
  type SkillLifecycleRecord,
} from "@goatcitadel/contracts";
import { SkillsService } from "@goatcitadel/skills";
import { Storage, createSqliteAsyncStorage } from "@goatcitadel/storage";
import { ApprovalEffectsService } from "./approval-resolution-effects-service.js";
import { CapabilitySkillsService } from "./capability-skills-service.js";
import { CapabilitySystemService } from "./capability-system-service.js";
import type { ServiceContext } from "./service-context.js";
import { SKILL_CONTENT_INTEGRITY_LIMITS, captureSkillContentIntegritySync } from "./skill-content-integrity.js";
import {
  SKILL_LIFECYCLE_APPROVAL_CHAIN_LIMIT,
  SkillStateService,
  buildActivationPolicyStateMaterial,
  type SkillStateMutationPendingOutcome,
  type SkillStateServiceHost,
} from "./skill-state-service.js";
import { SkillLifecycleApplyError } from "./skill-governance-journey-producer.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

interface Harness {
  storage: Storage;
  asyncStorage: ReturnType<typeof createSqliteAsyncStorage>;
  service: SkillStateService;
  publishRealtime: ReturnType<typeof vi.fn>;
  host: SkillStateServiceHost;
  requesterId: string;
  resolverId: string;
}

function createHarness(options?: {
  skills?: string[];
  /** The loaded skills with their name, source and folder, as the Gateway's own list hands them over. */
  loadedSkills?: Array<Pick<LoadedSkill, "skillId" | "name" | "source" | "dir">>;
  withoutAuthority?: boolean;
  /** Host callbacks that replace the harness's own, such as a real skill loader's list and reload. */
  host?: Partial<SkillStateServiceHost>;
}): Harness {
  const storage = storages.open({ transcriptsDir: ".", auditDir: "." });
  const asyncStorage = createSqliteAsyncStorage(storage);
  cleanups.push(() => storage.close());
  const publishRealtime = vi.fn();
  const host: SkillStateServiceHost = {
    listSkills: async () =>
      options?.loadedSkills ?? (options?.skills ?? ["skill-alpha", "skill-beta"]).map((skillId) => ({ skillId })),
    recordAutonomousMutation: vi.fn(),
    recordDevDiagnostic: vi.fn(),
    publishRealtime,
    ...options?.host,
  };
  const service = new SkillStateService(
    {
      storage: asyncStorage,
      systemSettings: asyncStorage.systemSettings,
      skillAggregateRevisions: asyncStorage.skillAggregateRevisions,
      ...(options?.withoutAuthority
        ? {}
        : {
            approvalAuthority: {
              approvals: asyncStorage.approvals,
              approvalEvents: asyncStorage.approvalEvents,
              governanceJourneyEvents: asyncStorage.governanceJourneyEvents,
            },
          }),
    },
    host,
  );
  return {
    storage,
    asyncStorage,
    service,
    publishRealtime,
    host,
    requesterId: "operator-requester",
    resolverId: "operator-resolver",
  };
}

function countRows(harness: Harness, table: string): number {
  const row = harness.storage.gatewaySql.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
  return Number(row.count);
}

function readSkillRow(harness: Harness, skillId: string): { state: string; note: string | null } | undefined {
  return harness.storage.gatewaySql
    .prepare(`SELECT state, note FROM skill_state WHERE skill_id = @skillId`)
    .get({ skillId }) as { state: string; note: string | null } | undefined;
}

function readGovernedEvent(
  harness: Harness,
  eventId: string,
): { operation: string; actorType: string; approvalId: string | null; actorId: string } | undefined {
  return harness.storage.gatewaySql
    .prepare(
      `SELECT operation, actor_type AS actorType, approval_id AS approvalId, actor_id AS actorId
       FROM governed_lifecycle_events WHERE event_id = @eventId`,
    )
    .get({ eventId }) as
    | { operation: string; actorType: string; approvalId: string | null; actorId: string }
    | undefined;
}

async function requestPending(
  harness: Harness,
  skillId: string,
  state: "enabled" | "sleep" | "disabled",
  note?: string,
): Promise<SkillStateMutationPendingOutcome> {
  const revision = harness.storage.skillAggregateRevisions.ensure("runtime_skill", skillId).revision;
  const outcome = await harness.service.requestSkillStateApproval(skillId, state, note, {
    expectedRevision: revision,
    requesterId: harness.requesterId,
  });
  if (!outcome.pendingApproval) throw new Error("expected a pending approval");
  return outcome as SkillStateMutationPendingOutcome;
}

/** The declined approval a stored skill approval names in its binding, if any. */
function readSupersededApprovalId(harness: Harness, approvalId: string): unknown {
  const payload = harness.storage.approvals.get(approvalId).payload as { skillLifecycle?: Record<string, unknown> };
  return payload.skillLifecycle?.supersedesApprovalId;
}

describe("skill state substrate (reads, defaults, usage metadata)", () => {
  it("ensures default rows, reads decorated states, and records usage", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha", "skill-alpha", "skill-beta"]);
    const states = await harness.service.readSkillStates();
    expect(states.get("skill-alpha")).toMatchObject({ state: "enabled", revision: 1 });
    expect(states.get("skill-beta")).toMatchObject({ state: "enabled" });
    await harness.service.recordSkillUsage(["skill-alpha", " ", "skill-alpha"]);
    expect((await harness.service.readSkillStates()).get("skill-alpha")).toMatchObject({ usageCount: 1 });
  });

  it("never puts back a removed skill's use entry when its count races the removal", async () => {
    const harness = createHarness();
    const now = "2026-11-15T00:00:00.000Z";
    harness.storage.skillLifecycle.upsert({
      skillId: "extra:kept",
      category: "community_imported",
      lifecycleState: "approved",
      trustLabel: "Approved upstream snapshot",
      createdAt: now,
      updatedAt: now,
    });
    harness.storage.systemSettings.set("skill_state_metadata_v1", {
      "extra:gone": { pinned: true, usageCount: 4 },
      "extra:kept": { usageCount: 1 },
    });
    // A removal of extra:gone commits between this count's read and its write.
    const settings = harness.storage.systemSettings;
    const compareAndSet = vi.spyOn(settings, "compareAndSet");
    const realGet = settings.get.bind(settings);
    let raced = false;
    vi.spyOn(settings, "get").mockImplementation(((key: string) => {
      const value = realGet(key);
      if (!raced && key === "skill_state_metadata_v1") {
        raced = true;
        settings.set("skill_state_metadata_v1", { "extra:kept": { usageCount: 1 } });
      }
      return value;
    }) as typeof settings.get);

    await harness.service.recordSkillUsage(["extra:gone", "extra:kept"]);

    const stored = settings.get<Record<string, unknown>>("skill_state_metadata_v1")?.value;
    expect(stored).not.toHaveProperty("extra:gone");
    expect(stored).toMatchObject({ "extra:kept": { usageCount: 2 } });
    // The first write lost its compare and set to the removal; the retry read the value after it.
    expect(compareAndSet).toHaveBeenCalledTimes(2);
  });

  it("stops counting a skill whose record a removal deleted between the count's read and its write", async () => {
    const harness = createHarness();
    const now = "2026-11-15T00:00:00.000Z";
    for (const skillId of ["extra:gone", "extra:kept"])
      harness.storage.skillLifecycle.upsert({
        skillId,
        category: "community_imported",
        lifecycleState: "approved",
        trustLabel: "Approved upstream snapshot",
        createdAt: now,
        updatedAt: now,
      });
    const settings = harness.storage.systemSettings;
    settings.set("skill_state_metadata_v1", {
      "extra:gone": { usageCount: 4 },
      "extra:kept": { usageCount: 1 },
    });
    // The removal deletes the record and the entry together, after this count has seen both.
    const realCompareAndSet = settings.compareAndSet.bind(settings);
    let raced = false;
    vi.spyOn(settings, "compareAndSet").mockImplementation(((...args: Parameters<typeof settings.compareAndSet>) => {
      if (!raced) {
        raced = true;
        harness.storage.skillLifecycle.delete("extra:gone");
        settings.set("skill_state_metadata_v1", { "extra:kept": { usageCount: 1 } });
      }
      return realCompareAndSet(...args);
    }) as typeof settings.compareAndSet);

    await harness.service.recordSkillUsage(["extra:gone", "extra:kept"]);

    const stored = settings.get<Record<string, unknown>>("skill_state_metadata_v1")?.value;
    expect(stored).not.toHaveProperty("extra:gone");
    expect(stored).toMatchObject({ "extra:kept": { usageCount: 2 } });
  });

  it("gives no state or fence to a loaded imported skill whose folder is gone and that has no record", async () => {
    const harness = createHarness();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "goat-skill-state-gone-"));
    cleanups.push(() => fs.rmSync(parent, { recursive: true, force: true }));
    fs.mkdirSync(path.join(parent, "present"));
    const gone = { skillId: "extra:gone", source: "extra" as const, dir: path.join(parent, "gone") };
    const kept = { skillId: "extra:kept", source: "extra" as const, dir: path.join(parent, "kept") };
    harness.storage.skillLifecycle.upsert({
      skillId: "extra:kept",
      category: "community_imported",
      lifecycleState: "revoked",
      trustLabel: "Revoked",
      createdAt: "2026-11-15T00:00:00.000Z",
      updatedAt: "2026-11-15T00:00:00.000Z",
    });

    await harness.service.ensureSkillStates([
      gone,
      kept,
      { skillId: "extra:present", source: "extra", dir: path.join(parent, "present") },
    ]);

    expect(readSkillRow(harness, "extra:gone")).toBeUndefined();
    expect(harness.storage.skillAggregateRevisions.get("runtime_skill", "extra:gone")).toBeUndefined();
    // A record still names it, or its folder is there: it gets its row and fence as before.
    expect(readSkillRow(harness, "extra:kept")).toMatchObject({ state: "enabled" });
    expect(readSkillRow(harness, "extra:present")).toMatchObject({ state: "enabled" });
    expect(harness.storage.skillAggregateRevisions.get("runtime_skill", "extra:present")).toBeDefined();
  });

  it("returns the default activation policy with a canonical revision", async () => {
    const harness = createHarness();
    expect(await harness.service.getActivationPolicy()).toMatchObject({
      revision: 1,
      guardedAutoThreshold: 0.72,
      requireFirstUseConfirmation: true,
    });
  });
});

// HX-402 P2: every operator skill-state mutation is approval-first. These
// tests model the NEW contract (coverage-preserving rewrite of the retired
// direct setSkillState/bulkSetSkillState/updateActivationPolicy flows):
// request -> approve -> recovered effect -> governed evidence, with the P0
// governed lifecycle owner as the immutable backstop.
describe("approval-first skill state mutations", () => {
  it("requests approval with zero pre-approval mutation and deterministic replayed identity", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);

    const envelope = await requestPending(harness, "skill-alpha", "disabled", "Pause for review");
    expect(envelope.pendingApproval).toMatchObject({
      kind: "skill.lifecycle",
      action: "skill_state_set",
      subjectKind: "skill",
      subjectId: "skill-alpha",
      status: "pending",
      replayed: false,
      skillIds: ["skill-alpha"],
    });
    expect(envelope.pendingApproval.approvalId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    // Byte-exact replay converges on the original approval identity.
    const replay = await requestPending(harness, "skill-alpha", "disabled", "Pause for review");
    expect(replay.pendingApproval.approvalId).toBe(envelope.pendingApproval.approvalId);
    expect(replay.pendingApproval.replayed).toBe(true);

    // No durable mutation before approval.
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });
    expect(countRows(harness, "governed_lifecycle_events")).toBe(0);
    // Requester Journey evidence commits atomically with the approval.
    const evidence = harness.storage.governanceJourneyEvents.findByIdempotencyKey(
      `skill:lifecycle:request:${envelope.pendingApproval.approvalId}`,
    );
    expect(evidence).toMatchObject({
      actorId: harness.requesterId,
      approvalId: envelope.pendingApproval.approvalId,
      action: "mutation_requested",
    });
    expect(harness.publishRealtime).toHaveBeenCalledWith(
      "skill_mutation_approval_requested",
      "skills",
      expect.objectContaining({ approvalId: envelope.pendingApproval.approvalId }),
    );
  });

  it("adds no Journey row, approval event or realtime notice when a pending approval is replayed", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "disabled", "Pause for review");
    const before = {
      approvals: countRows(harness, "approvals"),
      approvalEvents: countRows(harness, "approval_events"),
      journey: countRows(harness, "governance_journey_events"),
    };
    // The first request did write its evidence, so an unchanged count below means the replay wrote none.
    expect(before).toEqual({
      approvals: 1,
      approvalEvents: expect.any(Number),
      journey: expect.any(Number),
    });
    expect(before.approvalEvents).toBeGreaterThan(0);
    expect(before.journey).toBeGreaterThan(0);
    harness.publishRealtime.mockClear();

    const replay = await requestPending(harness, "skill-alpha", "disabled", "Pause for review");

    expect(replay.pendingApproval).toMatchObject({
      approvalId: first.pendingApproval.approvalId,
      status: "pending",
      replayed: true,
    });
    expect({
      approvals: countRows(harness, "approvals"),
      approvalEvents: countRows(harness, "approval_events"),
      journey: countRows(harness, "governance_journey_events"),
    }).toEqual(before);
    expect(harness.publishRealtime).not.toHaveBeenCalled();
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });
  });

  it("treats a byte-identical current state as a pure no-op with no approval row", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const revision = harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision;
    const outcome = await harness.service.requestSkillStateApproval("skill-alpha", "enabled", undefined, {
      expectedRevision: revision,
      requesterId: harness.requesterId,
    });
    expect(outcome.pendingApproval).toBeNull();
    expect(outcome).toMatchObject({ noMutationRequired: true });
    expect(countRows(harness, "approvals")).toBe(0);
    expect(countRows(harness, "governed_lifecycle_events")).toBe(0);
  });

  it("rejects unknown skills, stale revisions, and pinned skills at request time", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    await expect(
      harness.service.requestSkillStateApproval("skill-missing", "disabled", undefined, {
        expectedRevision: 1,
      }),
    ).rejects.toThrow(NotFoundError);
    await expect(
      harness.service.requestSkillStateApproval("skill-alpha", "disabled", undefined, {
        expectedRevision: 99,
      }),
    ).rejects.toThrow(/changed since revision/);
    harness.storage.systemSettings.set("skill_state_metadata_v1", { "skill-alpha": { pinned: true } });
    await expect(
      harness.service.requestSkillStateApproval("skill-alpha", "disabled", undefined, {
        expectedRevision: harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision,
      }),
    ).rejects.toThrow(/Pinned skill/);
  });

  it("fails closed without the canonical approval authority host", async () => {
    const harness = createHarness({ withoutAuthority: true });
    await harness.service.ensureSkillStates(["skill-alpha"]);
    await expect(
      harness.service.requestSkillStateApproval("skill-alpha", "disabled", undefined, { expectedRevision: 1 }),
    ).rejects.toThrow(/approval authority host/);
    await expect(harness.service.executeApprovedSkillLifecycleMutation({ approvalId: "missing" })).rejects.toThrow(
      /approval authority host/,
    );
  });

  it("executes an approved transition through the recovered effect and writes coupled governed evidence", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const envelope = await requestPending(harness, "skill-alpha", "sleep", "Quiet hours");

    // The executor refuses to run before the approval resolves.
    await expect(
      harness.service.executeApprovedSkillLifecycleMutation({ approvalId: envelope.pendingApproval.approvalId }),
    ).rejects.toThrow(SkillLifecycleApplyError);
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });

    harness.storage.approvals.resolve(envelope.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    const applied = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: envelope.pendingApproval.approvalId,
    });
    expect(applied).toMatchObject({
      disposition: "applied",
      action: "skill_state_set",
      subjectId: "skill-alpha",
      skillIds: ["skill-alpha"],
      changedCount: 1,
    });
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "sleep", note: "Quiet hours" });

    // Canonical mutation, immutable source, governed event, and Journey share the transaction.
    const governed = readGovernedEvent(harness, `skill-lifecycle:${envelope.pendingApproval.approvalId}:skill-alpha`);
    expect(governed).toMatchObject({
      operation: "slept",
      actorType: "operator",
      approvalId: envelope.pendingApproval.approvalId,
      actorId: harness.resolverId,
    });
    const activationEvents = harness.storage.gatewaySql
      .prepare(
        `SELECT event_id AS eventId, payload_json AS payloadJson FROM skill_activation_events WHERE skill_id = @skillId`,
      )
      .all({ skillId: "skill-alpha" }) as Array<{ eventId: string; payloadJson: string }>;
    expect(activationEvents.length).toBe(1);
    expect(JSON.parse(activationEvents[0]!.payloadJson)).toMatchObject({
      state: "sleep",
      approvalId: envelope.pendingApproval.approvalId,
    });
    // Revision advanced past the reviewed value.
    expect(harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision).toBe(2);

    // Exact effect replay converges on the committed evidence without double-mutating.
    const replay = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: envelope.pendingApproval.approvalId,
    });
    expect(replay).toMatchObject({ disposition: "applied", changedCount: 1 });
    expect(harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision).toBe(2);
    expect(countRows(harness, "governed_lifecycle_events")).toBe(1);
  });

  it("denial and expiry are zero-delta and terminal", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const denied = await requestPending(harness, "skill-alpha", "disabled");
    harness.storage.approvals.resolve(denied.pendingApproval.approvalId, {
      decision: "reject",
      resolvedBy: harness.resolverId,
    });
    await expect(
      harness.service.executeApprovedSkillLifecycleMutation({ approvalId: denied.pendingApproval.approvalId }),
    ).rejects.toThrow(/missing, foreign, malformed, or not approved/);
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });
    expect(countRows(harness, "governed_lifecycle_events")).toBe(0);

    // Unknown approvals are equally terminal.
    await expect(harness.service.executeApprovedSkillLifecycleMutation({ approvalId: "missing" })).rejects.toThrow(
      SkillLifecycleApplyError,
    );
  });

  it("conflicts terminally when canonical state drifts from the exact reviewed material", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const envelope = await requestPending(harness, "skill-alpha", "disabled", "Reviewed against enabled");
    harness.storage.approvals.resolve(envelope.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    // Drift the canonical state through the branded system path.
    await harness.service.systemDisableSkill("skill-alpha", "failsafe drift");
    await expect(
      harness.service.executeApprovedSkillLifecycleMutation({ approvalId: envelope.pendingApproval.approvalId }),
    ).rejects.toThrow(/drifted from the exact reviewed material/);
  });

  it("applies an approved bulk transition atomically with per-skill governed evidence", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha", "skill-beta"]);
    const revisions = {
      "skill-alpha": harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision,
      "skill-beta": harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-beta").revision,
    };
    const outcome = await harness.service.requestSkillStateBulkApproval(
      ["skill-beta", "skill-alpha"],
      "disabled",
      "Bulk pause",
      { expectedRevisionsBySkillId: revisions, requesterId: harness.requesterId },
    );
    if (!outcome.pendingApproval) throw new Error("expected pending bulk approval");
    expect(outcome.pendingApproval.subjectKind).toBe("skill_batch");
    expect(outcome.pendingApproval.skillIds).toEqual(["skill-alpha", "skill-beta"]);

    harness.storage.approvals.resolve(outcome.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    const applied = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: outcome.pendingApproval.approvalId,
    });
    expect(applied).toMatchObject({ disposition: "applied", changedCount: 2 });
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "disabled" });
    expect(readSkillRow(harness, "skill-beta")).toMatchObject({ state: "disabled" });
    expect(
      readGovernedEvent(harness, `skill-lifecycle:${outcome.pendingApproval.approvalId}:skill-beta`),
    ).toMatchObject({ operation: "disabled" });
  });

  it("converges effect replays of a mixed bulk whose no-op members never mint governed events", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha", "skill-beta"]);
    // skill-beta is ALREADY at the exact target state+note, so the bulk
    // approval binds it as a no-op member that will never mint a governed
    // event; skill-alpha is the only changing member.
    await harness.service.systemDisableSkill("skill-beta", "Bulk pause");
    const revisions = {
      "skill-alpha": harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision,
      "skill-beta": harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-beta").revision,
    };
    const outcome = await harness.service.requestSkillStateBulkApproval(
      ["skill-alpha", "skill-beta"],
      "disabled",
      "Bulk pause",
      { expectedRevisionsBySkillId: revisions, requesterId: harness.requesterId },
    );
    if (!outcome.pendingApproval) throw new Error("expected pending mixed bulk approval");
    expect(outcome.pendingApproval.skillIds).toEqual(["skill-alpha", "skill-beta"]);

    harness.storage.approvals.resolve(outcome.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    const applied = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: outcome.pendingApproval.approvalId,
    });
    expect(applied).toMatchObject({ disposition: "applied", changedCount: 1 });
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "disabled", note: "Bulk pause" });
    // Only the changed member minted a governed event under this approval.
    expect(
      readGovernedEvent(harness, `skill-lifecycle:${outcome.pendingApproval.approvalId}:skill-alpha`),
    ).toMatchObject({ operation: "disabled" });
    expect(
      readGovernedEvent(harness, `skill-lifecycle:${outcome.pendingApproval.approvalId}:skill-beta`),
    ).toBeUndefined();

    // Crash-recovery replay (lost completion lease, deferral after commit):
    // the effect re-executes and MUST converge on the committed evidence —
    // never terminally fail as false state drift — with an honest count.
    const replay = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: outcome.pendingApproval.approvalId,
    });
    expect(replay).toMatchObject({ disposition: "applied", changedCount: 1 });
    // Zero re-mutation: revisions and the governed-event set are unchanged.
    expect(harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision).toBe(
      revisions["skill-alpha"] + 1,
    );
    expect(harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-beta").revision).toBe(
      revisions["skill-beta"],
    );
    const approvalScoped = harness.storage.gatewaySql
      .prepare(`SELECT COUNT(*) AS count FROM governed_lifecycle_events WHERE approval_id = @approvalId`)
      .get({ approvalId: outcome.pendingApproval.approvalId }) as { count: number };
    expect(Number(approvalScoped.count)).toBe(1);
  });

  it("validates bulk revision maps exactly", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha", "skill-beta"]);
    await expect(
      harness.service.requestSkillStateBulkApproval(["skill-alpha"], "disabled", undefined, {
        expectedRevisionsBySkillId: {},
      }),
    ).rejects.toThrow(/expectedRevisionsBySkillId.skill-alpha/);
    await expect(
      harness.service.requestSkillStateBulkApproval(["skill-alpha"], "disabled", undefined, {
        expectedRevisionsBySkillId: { "skill-alpha": 1, "skill-ghost": 1 },
      }),
    ).rejects.toThrow(/Unexpected skill revision entries/);
  });
});

// The approval id follows from the request and the state it starts from. A pending or approved approval replays; after
// one is rejected (by a person or by expiry) or edited, asking again makes a fresh approval, linked to the declined one.
describe("asking again after a decline or expiry", () => {
  it("makes a fresh approval, linked to the rejected one, when the same change is asked again", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "disabled");
    harness.storage.approvals.resolve(first.pendingApproval.approvalId, {
      decision: "reject",
      resolvedBy: harness.resolverId,
    });
    harness.publishRealtime.mockClear();

    const again = await requestPending(harness, "skill-alpha", "disabled");

    expect(again.pendingApproval.approvalId).not.toBe(first.pendingApproval.approvalId);
    expect(again.pendingApproval).toMatchObject({
      status: "pending",
      replayed: false,
      requestSha256: first.pendingApproval.requestSha256,
      expectedStateSha256: first.pendingApproval.expectedStateSha256,
    });
    expect(readSupersededApprovalId(harness, again.pendingApproval.approvalId)).toBe(first.pendingApproval.approvalId);
    expect(harness.storage.approvals.get(first.pendingApproval.approvalId).status).toBe("rejected");
    // The fresh approval carries its own requester evidence and its own notice.
    expect(
      harness.storage.governanceJourneyEvents.findByIdempotencyKey(
        `skill:lifecycle:request:${again.pendingApproval.approvalId}`,
      ),
    ).toMatchObject({ actorId: harness.requesterId, approvalId: again.pendingApproval.approvalId });
    expect(harness.publishRealtime).toHaveBeenCalledExactlyOnceWith(
      "skill_mutation_approval_requested",
      "skills",
      expect.objectContaining({ approvalId: again.pendingApproval.approvalId }),
    );

    // While the fresh one waits, asking a third time hands it back.
    const third = await requestPending(harness, "skill-alpha", "disabled");
    expect(third.pendingApproval).toMatchObject({ approvalId: again.pendingApproval.approvalId, replayed: true });
    expect(countRows(harness, "approvals")).toBe(2);
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });
  });

  it("makes a fresh approval after the first one expires", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "sleep");
    harness.storage.approvals.resolve(
      first.pendingApproval.approvalId,
      { decision: "reject", resolvedBy: APPROVAL_EXPIRY_ACTOR_ID },
      { allowExpired: true },
    );

    const again = await requestPending(harness, "skill-alpha", "sleep");

    expect(again.pendingApproval).toMatchObject({ status: "pending", replayed: false });
    expect(again.pendingApproval.approvalId).not.toBe(first.pendingApproval.approvalId);
    expect(readSupersededApprovalId(harness, again.pendingApproval.approvalId)).toBe(first.pendingApproval.approvalId);
  });

  it("makes a fresh approval after an edited one", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "disabled", "Pause for review");
    // An edited skill approval never applies; an Inbox edit may also rewrite its stored payload.
    const stored = harness.storage.approvals.get(first.pendingApproval.approvalId);
    harness.storage.approvals.resolve(first.pendingApproval.approvalId, {
      decision: "edit",
      resolvedBy: harness.resolverId,
      editedPayload: { ...stored.payload, editedByOperator: true },
    });

    const again = await requestPending(harness, "skill-alpha", "disabled", "Pause for review");

    expect(again.pendingApproval).toMatchObject({ status: "pending", replayed: false });
    expect(again.pendingApproval.approvalId).not.toBe(first.pendingApproval.approvalId);
    expect(readSupersededApprovalId(harness, again.pendingApproval.approvalId)).toBe(first.pendingApproval.approvalId);
  });

  it("still replays a pending approval and an approved one", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "disabled");

    const whilePending = await requestPending(harness, "skill-alpha", "disabled");
    expect(whilePending.pendingApproval).toMatchObject({
      approvalId: first.pendingApproval.approvalId,
      status: "pending",
      replayed: true,
    });

    // Approved but not yet applied: the skill has not changed, so the same request hands back the approved one.
    harness.storage.approvals.resolve(first.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    const onceApproved = await requestPending(harness, "skill-alpha", "disabled");
    expect(onceApproved.pendingApproval).toMatchObject({
      approvalId: first.pendingApproval.approvalId,
      status: "approved",
      replayed: true,
    });
    expect(readSupersededApprovalId(harness, first.pendingApproval.approvalId)).toBeUndefined();
    expect(countRows(harness, "approvals")).toBe(1);
  });

  it("asks again for another requester after a decline instead of refusing it as a duplicate", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "disabled");
    const revision = harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision;
    // While it waits, the same change from someone else is someone else's request.
    await expect(
      harness.service.requestSkillStateApproval("skill-alpha", "disabled", undefined, {
        expectedRevision: revision,
        requesterId: "operator-other",
      }),
    ).rejects.toThrow(/already exists with different immutable request bytes/);
    harness.storage.approvals.resolve(first.pendingApproval.approvalId, {
      decision: "reject",
      resolvedBy: harness.resolverId,
    });

    const outcome = await harness.service.requestSkillStateApproval("skill-alpha", "disabled", undefined, {
      expectedRevision: revision,
      requesterId: "operator-other",
    });

    expect(outcome.pendingApproval).toMatchObject({ status: "pending", replayed: false });
    expect(
      harness.storage.governanceJourneyEvents.findByIdempotencyKey(
        `skill:lifecycle:request:${outcome.pendingApproval!.approvalId}`,
      ),
    ).toMatchObject({ actorId: "operator-other" });
  });

  it("executes the fresh approval through its own effect", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const first = await requestPending(harness, "skill-alpha", "sleep", "Quiet hours");
    harness.storage.approvals.resolve(first.pendingApproval.approvalId, {
      decision: "reject",
      resolvedBy: harness.resolverId,
    });
    const again = await requestPending(harness, "skill-alpha", "sleep", "Quiet hours");
    harness.storage.approvals.resolve(again.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });

    const applied = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: again.pendingApproval.approvalId,
    });

    expect(applied).toMatchObject({ disposition: "applied", subjectId: "skill-alpha", changedCount: 1 });
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "sleep", note: "Quiet hours" });
    expect(readGovernedEvent(harness, `skill-lifecycle:${again.pendingApproval.approvalId}:skill-alpha`)).toMatchObject(
      { operation: "slept", approvalId: again.pendingApproval.approvalId },
    );
    // The declined one stays declined and never applies.
    await expect(
      harness.service.executeApprovedSkillLifecycleMutation({ approvalId: first.pendingApproval.approvalId }),
    ).rejects.toThrow(SkillLifecycleApplyError);
    expect(countRows(harness, "governed_lifecycle_events")).toBe(1);
  });

  it("asks again for a bulk change and a policy change too", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha", "skill-beta"]);
    const revisions = {
      "skill-alpha": harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision,
      "skill-beta": harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-beta").revision,
    };
    const askBulk = () =>
      harness.service.requestSkillStateBulkApproval(["skill-alpha", "skill-beta"], "disabled", undefined, {
        expectedRevisionsBySkillId: revisions,
        requesterId: harness.requesterId,
      });
    const askPolicy = () =>
      harness.service.requestActivationPolicyApproval(
        { guardedAutoThreshold: 0.9 },
        { expectedRevision: 1, requesterId: harness.requesterId },
      );

    for (const ask of [askBulk, askPolicy]) {
      const first = (await ask()).pendingApproval!;
      harness.storage.approvals.resolve(first.approvalId, { decision: "reject", resolvedBy: harness.resolverId });
      const again = (await ask()).pendingApproval!;
      expect(again).toMatchObject({ status: "pending", replayed: false });
      expect(again.approvalId).not.toBe(first.approvalId);
      expect(readSupersededApprovalId(harness, again.approvalId)).toBe(first.approvalId);
    }
  });

  it("stops asking after a run of declines, leaving no half-made approval", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    for (let declined = 0; declined < SKILL_LIFECYCLE_APPROVAL_CHAIN_LIMIT; declined += 1) {
      const outcome = await requestPending(harness, "skill-alpha", "disabled");
      expect(outcome.pendingApproval.replayed).toBe(false);
      harness.storage.approvals.resolve(outcome.pendingApproval.approvalId, {
        decision: "reject",
        resolvedBy: harness.resolverId,
      });
    }
    const approvalsBefore = countRows(harness, "approvals");
    const journeyBefore = countRows(harness, "governance_journey_events");
    harness.publishRealtime.mockClear();

    const refused = harness.service.requestSkillStateApproval("skill-alpha", "disabled", undefined, {
      expectedRevision: harness.storage.skillAggregateRevisions.ensure("runtime_skill", "skill-alpha").revision,
      requesterId: harness.requesterId,
    });

    await expect(refused).rejects.toThrow(ConflictError);
    await expect(refused).rejects.toThrow(/turned down/);
    expect(approvalsBefore).toBe(SKILL_LIFECYCLE_APPROVAL_CHAIN_LIMIT);
    expect(countRows(harness, "approvals")).toBe(approvalsBefore);
    expect(countRows(harness, "governance_journey_events")).toBe(journeyBefore);
    expect(harness.publishRealtime).not.toHaveBeenCalled();
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });
  });
});

describe("approval-first activation policy", () => {
  it("keeps selector mode legacy until a revision-bound approval applies and permits governed rollback", async () => {
    const harness = createHarness();
    expect(await harness.service.getActivationPolicy()).toMatchObject({ selectionMode: "legacy", revision: 1 });
    for (const [index, selectionMode] of (["shadow", "ranked", "legacy"] as const).entries()) {
      const before = await harness.service.getActivationPolicy();
      const outcome = await harness.service.requestActivationPolicyApproval(
        { selectionMode },
        { expectedRevision: index + 1, requesterId: harness.requesterId },
      );
      if (!outcome.pendingApproval) throw new Error("expected selector policy approval");
      expect(await harness.service.getActivationPolicy()).toEqual(before);
      harness.storage.approvals.resolve(outcome.pendingApproval.approvalId, {
        decision: "approve",
        resolvedBy: harness.resolverId,
      });
      await harness.service.executeApprovedSkillLifecycleMutation({ approvalId: outcome.pendingApproval.approvalId });
      expect(await harness.service.getActivationPolicy()).toMatchObject({ selectionMode, revision: index + 2 });
      await harness.service.executeApprovedSkillLifecycleMutation({ approvalId: outcome.pendingApproval.approvalId });
      expect(await harness.service.getActivationPolicy()).toMatchObject({ selectionMode, revision: index + 2 });
    }
  });

  it("rejects invalid selector modes and keeps old legacy approval hash material unchanged", async () => {
    const harness = createHarness();
    await expect(
      harness.service.requestActivationPolicyApproval({ selectionMode: "automatic" as never }, { expectedRevision: 1 }),
    ).rejects.toThrow(/selectionMode/);
    expect(countRows(harness, "approvals")).toBe(0);
    const oldPolicy = { guardedAutoThreshold: 0.72, requireFirstUseConfirmation: true };
    expect(buildActivationPolicyStateMaterial({ ...oldPolicy, selectionMode: "legacy" }, 1)).toEqual(
      buildActivationPolicyStateMaterial(oldPolicy, 1),
    );
    expect(buildActivationPolicyStateMaterial({ ...oldPolicy, selectionMode: "ranked" }, 1)).not.toEqual(
      buildActivationPolicyStateMaterial(oldPolicy, 1),
    );
  });

  it("requests, approves, and applies a policy update with governed evidence; unchanged patches are no-ops", async () => {
    const harness = createHarness();
    const noOp = await harness.service.requestActivationPolicyApproval(
      { guardedAutoThreshold: 0.72 },
      { expectedRevision: 1, requesterId: harness.requesterId },
    );
    expect(noOp.pendingApproval).toBeNull();
    expect(countRows(harness, "approvals")).toBe(0);

    const outcome = await harness.service.requestActivationPolicyApproval(
      { guardedAutoThreshold: 0.9 },
      { expectedRevision: 1, requesterId: harness.requesterId },
    );
    if (!outcome.pendingApproval) throw new Error("expected pending policy approval");
    expect(outcome.pendingApproval).toMatchObject({
      action: "activation_policy_updated",
      subjectKind: "skill_activation_policy",
    });
    // Policy unchanged before approval.
    expect(await harness.service.getActivationPolicy()).toMatchObject({ guardedAutoThreshold: 0.72 });

    harness.storage.approvals.resolve(outcome.pendingApproval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    const applied = await harness.service.executeApprovedSkillLifecycleMutation({
      approvalId: outcome.pendingApproval.approvalId,
    });
    expect(applied).toMatchObject({ disposition: "applied", action: "activation_policy_updated" });
    expect(await harness.service.getActivationPolicy()).toMatchObject({ guardedAutoThreshold: 0.9, revision: 2 });
    expect(
      readGovernedEvent(harness, `skill-lifecycle:${outcome.pendingApproval.approvalId}:activation-policy`),
    ).toMatchObject({ operation: "activation_policy_updated" });

    // Replay converges.
    expect(
      await harness.service.executeApprovedSkillLifecycleMutation({ approvalId: outcome.pendingApproval.approvalId }),
    ).toMatchObject({ disposition: "applied" });
  });

  it("conflicts on stale policy revisions at request time", async () => {
    const harness = createHarness();
    await expect(
      harness.service.requestActivationPolicyApproval({ guardedAutoThreshold: 0.5 }, { expectedRevision: 7 }),
    ).rejects.toThrow(/changed since revision/);
  });
});

describe("branded fail-safe system disable", () => {
  it("disables with canonical row, activation event, governed system event, and Journey in one transaction", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const record = await harness.service.systemDisableSkill("skill-alpha", "curator:idle-archive");
    expect(record).toMatchObject({ skillId: "skill-alpha", state: "disabled", note: "curator:idle-archive" });
    const governedRows = harness.storage.gatewaySql
      .prepare(`SELECT operation, actor_type AS actorType FROM governed_lifecycle_events WHERE domain = 'skill_state'`)
      .all() as Array<{ operation: string; actorType: string }>;
    expect(governedRows).toHaveLength(1);
    expect(governedRows[0]).toMatchObject({ operation: "system_disabled", actorType: "system" });
    const journeyRows = harness.storage.gatewaySql
      .prepare(`SELECT COUNT(*) AS count FROM governance_journey_events WHERE action = 'system_disabled'`)
      .get() as { count: number };
    expect(Number(journeyRows.count)).toBe(1);

    // Idempotent repeat: no second governed claim.
    await harness.service.systemDisableSkill("skill-alpha", "curator:idle-archive");
    expect(countRows(harness, "governed_lifecycle_events")).toBe(1);
  });

  it("rejects unknown skills", async () => {
    const harness = createHarness();
    await expect(harness.service.systemDisableSkill("skill-ghost", "reason")).rejects.toThrow(NotFoundError);
  });
});

describe("curator idle snapshot capture/restore", () => {
  it("captures a snapshot and restores the prior state under system authority with Journey evidence", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    await harness.service.captureCuratorIdleSnapshot("skill-alpha");
    expect(harness.host.recordAutonomousMutation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "curator_archive", targetKey: "skill-alpha" }),
    );
    await harness.service.systemDisableSkill("skill-alpha", "curator:idle-archive");
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "disabled" });

    expect(await harness.service.restoreCuratorIdleSnapshot("skill-alpha")).toBe(true);
    expect(readSkillRow(harness, "skill-alpha")).toMatchObject({ state: "enabled" });
    const restoreJourney = harness.storage.gatewaySql
      .prepare(`SELECT COUNT(*) AS count FROM governance_journey_events WHERE action = 'system_restored'`)
      .get() as { count: number };
    expect(Number(restoreJourney.count)).toBe(1);
    expect(await harness.service.restoreCuratorIdleSnapshot("skill-ghost")).toBe(false);
  });

  it("swallows snapshot capture failures with a diagnostic", async () => {
    const harness = createHarness();
    const asyncStorage = createSqliteAsyncStorage(harness.storage);
    const failing = new SkillStateService(
      {
        storage: {
          ...asyncStorage,
          db: {
            prepare: () => {
              throw new Error("db down");
            },
          } as never,
        },
        systemSettings: asyncStorage.systemSettings,
        skillAggregateRevisions: asyncStorage.skillAggregateRevisions,
      },
      harness.host,
    );
    await failing.captureCuratorIdleSnapshot("skill-alpha");
    expect(harness.host.recordDevDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ event: "curator_idle_snapshot_failed" }),
    );
  });
});

describe("import events", () => {
  it("records validated and redirected import lifecycle events", async () => {
    const harness = createHarness();
    const validation = {
      candidate: {
        sourceProvider: "github",
        sourceRef: "https://github.com/example/skill",
        sourceType: "git_url",
        canonicalKey: "github:git_url:example/skill",
      },
      valid: true,
      riskLevel: "medium",
      inferredSkillName: "Example",
      inferredSkillId: "example",
      warnings: [],
      errors: [],
    } as never;
    await harness.service.recordSkillImportEvent(validation, "import_validated");
    await harness.service.recordSkillImportEvent(validation, "import_redirected");
    const rows = harness.storage.gatewaySql
      .prepare(`SELECT event_type AS eventType FROM skill_activation_events ORDER BY event_type`)
      .all() as Array<{ eventType: string }>;
    expect(rows.map((row) => row.eventType)).toEqual(["import_redirected", "import_validated"]);
  });
});

describe("approving a changed skill's files again (skill_integrity_reactivate)", () => {
  const FILES_CHANGED_WARNING =
    "This skill's files changed after you approved it, so the AI can't use it until you approve the new version.";
  const REFUSAL = "Only a workspace or managed skill whose files changed can be approved again.";
  const CHANGED_AGAIN = "This skill's files changed again. Refresh and review the new version.";
  const skillDirs: string[] = [];

  afterEach(() => {
    for (const dir of skillDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function skillDir(body = "Edited version.\n"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-skill-reactivate-"));
    skillDirs.push(dir);
    fs.writeFileSync(path.join(dir, "SKILL.md"), body);
    return dir;
  }

  /** The row an edit leaves: bound to the new bytes, and not callable until the operator approves them. */
  function demotedRow(
    skillId: string,
    source: LoadedSkill["source"],
    dir: string,
    overrides: Partial<SkillLifecycleRecord> = {},
  ): SkillLifecycleRecord {
    const integrity = captureSkillContentIntegritySync(dir);
    return {
      skillId,
      category: source === "managed" ? "optional" : "project_local",
      lifecycleState: "candidate",
      trustLabel: "Exact-byte review required",
      reviewWarning: FILES_CHANGED_WARNING,
      provenance: {
        source,
        contentIntegrity: {
          manifestVersion: integrity.manifestVersion,
          treeSha256: integrity.treeSha256,
          fileCount: integrity.fileCount,
          totalBytes: integrity.totalBytes,
          verified: true,
        },
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      ...overrides,
    };
  }

  function reactivationHarness(
    skillId: string,
    source: LoadedSkill["source"],
    dir: string,
    row: SkillLifecycleRecord | undefined,
  ) {
    const harness = createHarness({ loadedSkills: [{ skillId, name: "Meeting notes", source, dir }] });
    if (row) harness.storage.skillLifecycle.upsert(row);
    return harness;
  }

  /** The tree the skill's stored row names: what the operator's panel showed, unless a test says otherwise. */
  function shownTree(harness: Harness, skillId: string): string {
    return harness.storage.skillLifecycle.find(skillId)?.provenance?.contentIntegrity?.treeSha256 ?? "0".repeat(64);
  }

  async function requestReactivation(
    harness: Harness,
    skillId: string,
    expectedTreeSha256 = shownTree(harness, skillId),
  ): Promise<SkillStateMutationPendingOutcome> {
    return await harness.service.requestSkillIntegrityReactivation(skillId, expectedTreeSha256, {
      requesterId: harness.requesterId,
    });
  }

  function approve(harness: Harness, approvalId: string): void {
    harness.storage.approvals.resolve(approvalId, { decision: "approve", resolvedBy: harness.resolverId });
  }

  /** The approval effect worker over the harness's storage, applying through the skill state owner. */
  function approvalEffects(harness: Harness) {
    const backgroundTasks = new Set<Promise<void>>();
    const effects = new ApprovalEffectsService(
      { storage: harness.asyncStorage, publishRealtime: vi.fn() } as unknown as ServiceContext,
      {
        backgroundTasks,
        wakeDurableRun: vi.fn(() => ({ outcome: "not_found" }) as never),
        requestRunProcessing: vi.fn(),
        findProactiveDurableRunIdsForApproval: vi.fn(() => []),
        executeCodeModePendingApproval: vi.fn(),
        executeApprovedPendingAction: vi.fn(),
        enqueueAfterHooks: vi.fn(),
        resolveApprovalHookWorkspaceId: vi.fn(() => "default"),
        executeApprovedSkillLifecycleMutation: (input) => harness.service.executeApprovedSkillLifecycleMutation(input),
      },
    );
    return {
      async enqueue(approvalId: string) {
        const enqueued = await effects.enqueueResolutionEffects(harness.storage.approvals.get(approvalId), {
          decision: "approve",
          resolvedBy: harness.resolverId,
        });
        const effect = enqueued.find((item) => item.effectKind === "skill_lifecycle_apply");
        if (!effect) throw new Error("expected a skill_lifecycle_apply effect");
        return effect;
      },
      async drain() {
        effects.requestEffectProcessing();
        await Promise.all([...backgroundTasks]);
        effects.stopWorker();
      },
    };
  }

  /** The loaded skill a folder holds, as the skill loader hands it over. */
  function loadedSkillAt(skillId: string, dir: string): LoadedSkill {
    return {
      skillId,
      name: "Meeting notes",
      dir,
      instructionBody: "Approved version.",
      source: "workspace",
      declaredTools: [],
      requires: [],
      keywords: [],
      mtime: "2026-12-03T00:00:00.000Z",
    };
  }

  /**
   * The capability catalog the AI plans with, reading the same stored rows and switches as the skill state owner. It
   * takes the loaded skills, or a reader of them such as a real loader's cache.
   */
  function capabilityCatalog(harness: Harness, skills: LoadedSkill[] | (() => LoadedSkill[])): CapabilitySystemService {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-skill-reactivate-root-"));
    skillDirs.push(rootDir);
    const unavailable = vi.fn(async (): Promise<never> => {
      throw new Error("This fixture must not execute tools or approvals.");
    });
    return new CapabilitySystemService({
      rootDir,
      storage: harness.asyncStorage,
      runtimeConfig: {
        candidateRoot: "candidates",
        codeModeArtifactRoot: "code",
        tempRoot: "temp",
        codeModeSandbox: { mode: "best_effort_host", required: true, bestEffortHostEnabled: false },
      },
      listLoadedSkills: typeof skills === "function" ? skills : () => skills,
      listToolCatalog: () => [],
      listSwitchedOffToolNames: () => new Set(),
      readSkillStates: () => harness.service.readSkillStates(),
      readFeatureFlags: async () => ({ codeModeV1Enabled: false }),
      invokeTool: unavailable,
      createApproval: unavailable,
      resolveApproval: unavailable,
      publishRealtime: async () => {},
      readPolicySnapshot: async () => ({}),
    });
  }

  /**
   * One workspace skill on disk end to end, as the Gateway wires it: the skill loader with its cache, the catalog over
   * that cache, the skill state owner reading and refreshing it, and the panel's details. `duringRefresh` runs once,
   * when the details next read the skills afresh, with the writer of the skill's SKILL.md.
   */
  async function loaderInstall(options?: { duringRefresh?: (write: (text: string) => void) => void }) {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-skill-reactivate-install-"));
    skillDirs.push(rootDir);
    const workspaceRoot = path.join(rootDir, "skills", "workspace");
    const dir = path.join(workspaceRoot, "meeting-notes");
    fs.mkdirSync(dir, { recursive: true });
    const write = (text: string) =>
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: meeting-notes\ndescription: Notes from a meeting.\n---\n${text}\n`,
      );
    write("Approved version.");
    const loader = new SkillsService([{ source: "workspace", dir: workspaceRoot }], { warn: vi.fn(), error: vi.fn() });
    await loader.reload();
    const harness = createHarness({
      host: { listSkills: async () => loader.list(), reloadSkills: async () => await loader.reload() },
    });
    const catalog = capabilityCatalog(harness, () => loader.list());
    let duringRefresh = options?.duringRefresh;
    const none = async () => [];
    const panel = new CapabilitySkillsService({
      listSkills: async (workspaceId) => await catalog.listSkills("ALL", workspaceId),
      listInspectableCatalog: none,
      listPendingApprovals: none,
      listSwitchableSkillIds: none,
      listWorkspaceTurnSkills: none,
      shippedSkillDirs: () => ({ packs: new Set<string>() }),
      deploymentProfile: () => "trusted_local",
      readApprovalSkipSetting: async () => false,
      listSkillHub: async () => ({ items: [] }),
      findSkillHubSnapshot: async () => undefined,
      listPluginSkills: async () => new Map(),
      listRemovedPluginSkills: async () => new Map(),
      reloadSkills: async () => {
        duringRefresh?.(write);
        duringRefresh = undefined;
        await loader.reload();
      },
    });
    const listed = async () => (await catalog.listSkills())[0];
    return { harness, loader, panel, write, listed, skillId: "workspace:meeting-notes" };
  }

  it.each([
    ["workspace", "workspace:meeting-notes", "project_local", "approved", "Project-local"],
    ["managed", "managed:meeting-notes", "optional", "trusted", "Managed optional"],
  ] as const)(
    "lets the operator approve a changed %s skill's files, and leaves its switch as it was",
    async (source, skillId, category, lifecycleState, trustLabel) => {
      const dir = skillDir();
      const row = demotedRow(skillId, source, dir);
      const harness = reactivationHarness(skillId, source, dir, row);
      await harness.service.ensureSkillStates([skillId]);
      harness.storage.gatewaySql
        .prepare(`UPDATE skill_state SET state = 'disabled' WHERE skill_id = @skillId`)
        .run({ skillId });
      const approvedTree = row.provenance!.contentIntegrity!;

      const outcome = await requestReactivation(harness, skillId);
      const { approvalId } = outcome.pendingApproval;
      expect(outcome.pendingApproval).toMatchObject({
        status: "pending",
        kind: "skill.lifecycle",
        action: "skill_integrity_reactivate",
        subjectKind: "skill",
        subjectId: skillId,
        skillIds: [skillId],
        replayed: false,
      });
      const approval = harness.storage.approvals.get(approvalId);
      expect(approval.preview).toMatchObject({
        title: "Approve this skill's changed files",
        action: "skill_integrity_reactivate",
        skillId,
        skillName: "Meeting notes",
        treeSha256: approvedTree.treeSha256,
      });
      expect((approval.payload as { request: { mutation: unknown } }).request.mutation).toEqual({
        skillId,
        manifestVersion: approvedTree.manifestVersion,
        treeSha256: approvedTree.treeSha256,
        fileCount: approvedTree.fileCount,
        totalBytes: approvedTree.totalBytes,
      });
      // Asking changes nothing, and asking again hands back the same approval.
      expect(harness.storage.skillLifecycle.find(skillId)).toEqual(row);
      expect((await requestReactivation(harness, skillId)).pendingApproval).toMatchObject({
        approvalId,
        replayed: true,
      });

      approve(harness, approvalId);
      const applied = await harness.service.executeApprovedSkillLifecycleMutation({ approvalId });
      expect(applied).toEqual({
        disposition: "applied",
        action: "skill_integrity_reactivate",
        subjectKind: "skill",
        subjectId: skillId,
        skillIds: [skillId],
        changedCount: 1,
      });

      const reactivated = harness.storage.skillLifecycle.find(skillId);
      expect(reactivated).toMatchObject({
        skillId,
        category,
        lifecycleState,
        trustLabel,
        provenance: { source, contentIntegrity: { ...approvedTree, verified: true } },
        createdAt: row.createdAt,
      });
      expect(reactivated?.reviewWarning).toBeUndefined();
      // The switch stays off: approving the files never turns the skill on.
      expect(readSkillRow(harness, skillId)).toMatchObject({ state: "disabled" });

      expect(readGovernedEvent(harness, `skill-lifecycle:${approvalId}:${skillId}`)).toMatchObject({
        operation: "enabled",
        actorType: "operator",
        approvalId,
        actorId: harness.resolverId,
      });
      const journey = harness.storage.governanceJourneyEvents.findByIdempotencyKey(
        `skill:lifecycle:${approvalId}:${skillId}:integrity_reactivated`,
      );
      expect(journey).toMatchObject({
        action: "integrity_reactivated",
        approvalId,
        actorId: harness.resolverId,
        provenance: { requesterId: harness.requesterId },
        summary: { treeSha256: approvedTree.treeSha256 },
      });
      expect(journey?.summary).not.toHaveProperty("previousTreeSha256");
      const activation = harness.storage.gatewaySql
        .prepare(
          `SELECT event_type AS eventType, payload_json AS payloadJson FROM skill_activation_events WHERE skill_id = @skillId`,
        )
        .all({ skillId }) as Array<{ eventType: string; payloadJson: string }>;
      expect(activation).toHaveLength(1);
      expect(activation[0]!.eventType).toBe("integrity_reactivated");
      expect(JSON.parse(activation[0]!.payloadJson)).toMatchObject({ approvalId, treeSha256: approvedTree.treeSha256 });
      expect(JSON.parse(activation[0]!.payloadJson)).not.toHaveProperty("previousTreeSha256");
      expect(harness.storage.skillAggregateRevisions.ensure("runtime_skill", skillId).revision).toBe(2);
      expect(harness.publishRealtime).toHaveBeenCalledWith("skill_integrity_reactivated", "skills", {
        approvalId,
        skillId,
      });

      // The effect's replay converges on what it committed.
      expect(await harness.service.executeApprovedSkillLifecycleMutation({ approvalId })).toMatchObject({
        disposition: "applied",
        changedCount: 1,
      });
      expect(countRows(harness, "governed_lifecycle_events")).toBe(1);
      expect(harness.storage.skillAggregateRevisions.ensure("runtime_skill", skillId).revision).toBe(2);
    },
  );

  it("refuses files that changed again since the read the operator saw, before any approval", async () => {
    const dir = skillDir();
    const row = demotedRow("workspace:meeting-notes", "workspace", dir);
    const harness = reactivationHarness("workspace:meeting-notes", "workspace", dir, row);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "Edited again before asking.\n");

    const refusal = await requestReactivation(harness, "workspace:meeting-notes").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConflictError);
    expect(refusal).toMatchObject({
      code: "WRITE_CONFLICT",
      message: CHANGED_AGAIN,
      details: { reason: "files_changed_again" },
    });
    // Naming the files on disk doesn't help: no read showed them, so the stored row still names the old ones.
    await expect(
      requestReactivation(harness, "workspace:meeting-notes", captureSkillContentIntegritySync(dir).treeSha256),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT", details: { reason: "files_changed_again" } });
    expect(countRows(harness, "approvals")).toBe(0);
    expect(harness.storage.skillLifecycle.find("workspace:meeting-notes")).toEqual(row);
  });

  it("refuses the files the operator was shown once another read bound newer ones, and asks for those", async () => {
    const skillId = "workspace:meeting-notes";
    const dir = skillDir("Version one.\n");
    const harness = createHarness({ loadedSkills: [loadedSkillAt(skillId, dir)] });
    harness.storage.skillLifecycle.upsert(demotedRow(skillId, "workspace", dir));
    const shown = shownTree(harness, skillId);
    // Another tab's read sees newer files and binds the row to them before this operator's request arrives.
    fs.writeFileSync(path.join(dir, "SKILL.md"), "Version two.\n");
    await capabilityCatalog(harness, [loadedSkillAt(skillId, dir)]).listSkills();
    const rebound = shownTree(harness, skillId);
    expect(rebound).not.toBe(shown);

    const refusal = await requestReactivation(harness, skillId, shown).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConflictError);
    expect(refusal).toMatchObject({
      code: "WRITE_CONFLICT",
      message: CHANGED_AGAIN,
      details: { reason: "files_changed_again" },
    });
    expect(countRows(harness, "approvals")).toBe(0);

    // The files on disk, which the row now names, are what a request that was shown them asks for.
    const outcome = await requestReactivation(harness, skillId, rebound);
    expect(outcome.pendingApproval).toMatchObject({
      status: "pending",
      action: "skill_integrity_reactivate",
      replayed: false,
    });
    expect(harness.storage.approvals.get(outcome.pendingApproval.approvalId).preview).toMatchObject({
      treeSha256: rebound,
    });
  });

  it("refuses a legacy row no read has bound to its files yet, before any approval", async () => {
    const dir = skillDir();
    const legacy = demotedRow("workspace:legacy", "workspace", dir, { provenance: { source: "workspace" } });
    const harness = reactivationHarness("workspace:legacy", "workspace", dir, legacy);

    await expect(requestReactivation(harness, "workspace:legacy")).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
      message: CHANGED_AGAIN,
      details: { reason: "files_changed_again" },
    });
    expect(countRows(harness, "approvals")).toBe(0);
  });

  it("fails the apply with state drift when the files change between the request and the apply", async () => {
    const dir = skillDir();
    const row = demotedRow("workspace:meeting-notes", "workspace", dir);
    const harness = reactivationHarness("workspace:meeting-notes", "workspace", dir, row);
    const { approvalId } = (await requestReactivation(harness, "workspace:meeting-notes")).pendingApproval;
    approve(harness, approvalId);

    fs.writeFileSync(path.join(dir, "SKILL.md"), "Edited again after the request.\n");
    const failure = await harness.service
      .executeApprovedSkillLifecycleMutation({ approvalId })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SkillLifecycleApplyError);
    expect((failure as SkillLifecycleApplyError).code).toBe("skill_lifecycle_state_drift");
    expect(harness.storage.skillLifecycle.find("workspace:meeting-notes")).toEqual(row);
    expect(countRows(harness, "governed_lifecycle_events")).toBe(0);
  });

  it("keeps the approval when the files can't be read at apply, and applies once they read the same", async () => {
    const dir = skillDir();
    const row = demotedRow("workspace:meeting-notes", "workspace", dir);
    const harness = reactivationHarness("workspace:meeting-notes", "workspace", dir, row);
    const { approvalId } = (await requestReactivation(harness, "workspace:meeting-notes")).pendingApproval;
    approve(harness, approvalId);
    const blocker = path.join(dir, "blocker.bin");
    fs.writeFileSync(blocker, Buffer.alloc(SKILL_CONTENT_INTEGRITY_LIMITS.maxFileBytes + 1));

    const failure = await harness.service
      .executeApprovedSkillLifecycleMutation({ approvalId })
      .catch((error: unknown) => error);
    // A plain infrastructure error, never the terminal drift: nothing changed, the files just couldn't be checked.
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SkillLifecycleApplyError);
    expect(harness.storage.skillLifecycle.find("workspace:meeting-notes")).toEqual(row);
    expect(countRows(harness, "governed_lifecycle_events")).toBe(0);

    // The approval's own effect schedules a retry instead of failing.
    const worker = approvalEffects(harness);
    const effect = await worker.enqueue(approvalId);
    await worker.drain();
    const deferred = harness.storage.approvalEffects.get(effect.effectId);
    expect(deferred.status).not.toBe("failed");
    expect(deferred.status).not.toBe("completed");
    expect(deferred.result).toMatchObject({ deliveryState: "retry_scheduled", delivered: false });

    fs.rmSync(blocker);
    expect(await harness.service.executeApprovedSkillLifecycleMutation({ approvalId })).toMatchObject({
      disposition: "applied",
      action: "skill_integrity_reactivate",
    });
    expect(harness.storage.skillLifecycle.find("workspace:meeting-notes")).toMatchObject({
      lifecycleState: "approved",
      trustLabel: "Project-local",
    });
  });

  it("fails the apply with state drift when the stored row changed since the request", async () => {
    const dir = skillDir();
    const row = demotedRow("workspace:meeting-notes", "workspace", dir);
    const harness = reactivationHarness("workspace:meeting-notes", "workspace", dir, row);
    const { approvalId } = (await requestReactivation(harness, "workspace:meeting-notes")).pendingApproval;
    approve(harness, approvalId);
    const revoked = { ...row, lifecycleState: "revoked" as const, trustLabel: "Revoked" };
    harness.storage.skillLifecycle.upsert(revoked);

    await expect(harness.service.executeApprovedSkillLifecycleMutation({ approvalId })).rejects.toMatchObject({
      code: "skill_lifecycle_state_drift",
    });
    expect(harness.storage.skillLifecycle.find("workspace:meeting-notes")).toMatchObject({
      lifecycleState: "revoked",
    });
  });

  it.each<[string, LoadedSkill["source"], (dir: string) => Partial<SkillLifecycleRecord> | undefined]>([
    ["a built-in skill", "bundled", () => ({ category: "built_in" })],
    [
      "a community imported skill",
      "extra",
      () => ({ category: "community_imported", trustLabel: "Imported/community" }),
    ],
    ["a self-generated skill", "extra", () => ({ category: "self_generated" })],
    ["a revoked skill", "workspace", () => ({ lifecycleState: "revoked", trustLabel: "Revoked" })],
    ["a deprecated skill", "workspace", () => ({ lifecycleState: "deprecated" })],
    [
      "a skill the AI can already use",
      "workspace",
      () => ({ lifecycleState: "approved", trustLabel: "Project-local", reviewWarning: undefined }),
    ],
    ["a skill with no lifecycle row", "workspace", () => undefined],
  ])("refuses %s before any approval", async (_label, source, change) => {
    const dir = skillDir();
    const overrides = change(dir);
    const row = overrides ? demotedRow("skill-x", source, dir, overrides) : undefined;
    const harness = reactivationHarness("skill-x", source, dir, row);

    const refusal = await requestReactivation(harness, "skill-x").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConflictError);
    expect(refusal).toMatchObject({ message: REFUSAL, details: { reason: "not_reactivatable" } });
    expect(countRows(harness, "approvals")).toBe(0);
  });

  it("refuses a skill whose files can't be read now, and one the install doesn't load", async () => {
    const dir = skillDir();
    const harness = reactivationHarness("workspace:meeting-notes", "workspace", dir, undefined);
    harness.storage.skillLifecycle.upsert(demotedRow("workspace:meeting-notes", "workspace", dir));
    fs.writeFileSync(path.join(dir, "blocker.bin"), Buffer.alloc(SKILL_CONTENT_INTEGRITY_LIMITS.maxFileBytes + 1));

    await expect(requestReactivation(harness, "workspace:meeting-notes")).rejects.toThrow(REFUSAL);
    await expect(requestReactivation(harness, "workspace:unknown")).rejects.toThrow(REFUSAL);
    expect(countRows(harness, "approvals")).toBe(0);
  });

  it("keeps a changed skill out of the AI's callable catalog until its approved files are applied", async () => {
    const skillId = "workspace:meeting-notes";
    const dir = skillDir("Approved version.\n");
    const skill: LoadedSkill = {
      skillId,
      name: "Meeting notes",
      dir,
      instructionBody: "Approved version.",
      source: "workspace",
      declaredTools: [],
      requires: [],
      keywords: [],
      mtime: "2026-12-03T00:00:00.000Z",
    };
    const harness = createHarness({ loadedSkills: [skill] });
    const catalog = capabilityCatalog(harness, [skill]);
    const listed = async () => (await catalog.listSkills())[0];
    const callableIds = async () => (await catalog.listCatalog("callable")).map((entry) => entry.capabilityId);

    expect(await listed()).toMatchObject({ lifecycleState: "approved", callable: true });
    expect(await callableIds()).toContain(`skill:${skillId}`);

    fs.writeFileSync(path.join(dir, "SKILL.md"), "Edited version.\n");
    expect(await listed()).toMatchObject({
      lifecycleState: "candidate",
      callable: false,
      reviewWarning: FILES_CHANGED_WARNING,
    });
    expect(await callableIds()).not.toContain(`skill:${skillId}`);

    // Asking, and even approving, is not applying: the AI still can't use it.
    const { approvalId } = (await requestReactivation(harness, skillId)).pendingApproval;
    expect(await listed()).toMatchObject({ lifecycleState: "candidate", callable: false });
    approve(harness, approvalId);
    expect(await callableIds()).not.toContain(`skill:${skillId}`);

    await harness.service.executeApprovedSkillLifecycleMutation({ approvalId });
    expect(await listed()).toMatchObject({ lifecycleState: "approved", callable: true, trustLabel: "Project-local" });
    expect(await callableIds()).toContain(`skill:${skillId}`);
  });

  it("asks afresh when approved files come back after another edit, and applies the new approval", async () => {
    const skillId = "workspace:meeting-notes";
    const dir = skillDir("Version B.\n");
    const skill = loadedSkillAt(skillId, dir);
    const harness = createHarness({ loadedSkills: [skill] });
    harness.storage.skillLifecycle.upsert(demotedRow(skillId, "workspace", dir));
    const catalog = capabilityCatalog(harness, [skill]);
    const listed = async () => (await catalog.listSkills())[0];

    const first = (await requestReactivation(harness, skillId)).pendingApproval;
    approve(harness, first.approvalId);
    await harness.service.executeApprovedSkillLifecycleMutation({ approvalId: first.approvalId });
    expect(await listed()).toMatchObject({ lifecycleState: "approved", callable: true });

    // Edited to C, then put back to B: each read demotes it, and the row ends up as it was when B was first asked for.
    fs.writeFileSync(path.join(dir, "SKILL.md"), "Version C.\n");
    expect(await listed()).toMatchObject({ lifecycleState: "candidate", callable: false });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "Version B.\n");
    expect(await listed()).toMatchObject({ lifecycleState: "candidate", callable: false });

    const second = (await requestReactivation(harness, skillId)).pendingApproval;
    expect(second).toMatchObject({ status: "pending", action: "skill_integrity_reactivate", replayed: false });
    expect(second.approvalId).not.toBe(first.approvalId);
    approve(harness, second.approvalId);
    expect(
      await harness.service.executeApprovedSkillLifecycleMutation({ approvalId: second.approvalId }),
    ).toMatchObject({ disposition: "applied", changedCount: 1 });
    expect(await listed()).toMatchObject({ lifecycleState: "approved", callable: true });
    expect(readGovernedEvent(harness, `skill-lifecycle:${second.approvalId}:${skillId}`)).toBeDefined();
    expect(countRows(harness, "governed_lifecycle_events")).toBe(2);
  });

  it("shows the panel the edited instructions the approval binds, though the loader read the old ones", async () => {
    const { harness, loader, panel, write, listed, skillId } = await loaderInstall();
    expect(await listed()).toMatchObject({ lifecycleState: "approved", callable: true });

    // Edited on disk with no reload: the loader's cache still holds the approved instructions.
    write("Edited version.");
    expect(await listed()).toMatchObject({ lifecycleState: "candidate", callable: false });
    expect(loader.list()[0]?.instructionBody).toContain("Approved version.");

    const detail = await panel.detail("default", skillId);
    expect(detail.instructionBody).toContain("Edited version.");
    expect(detail.instructionBody).not.toContain("Approved version.");
    expect(detail.reactivatable).toBe(true);
    // The tree the details name is the one the stored row binds, so a request for it is the approval of what was shown.
    expect(detail.provenance?.treeSha256).toBe(shownTree(harness, skillId));
    const { approvalId } = (await requestReactivation(harness, skillId, detail.provenance!.treeSha256)).pendingApproval;
    expect(harness.storage.approvals.get(approvalId).preview).toMatchObject({
      treeSha256: detail.provenance?.treeSha256,
    });
  });

  it("offers nothing to approve on details whose files changed again while they were read", async () => {
    const { panel, write, listed, skillId } = await loaderInstall({ duringRefresh: (edit) => edit("Edited again.") });
    await listed();
    write("Edited version.");
    expect(await listed()).toMatchObject({ lifecycleState: "candidate", callable: false });

    const changing = await panel.detail("default", skillId);
    expect(changing.reactivatable).toBeUndefined();

    // The next read shows the files as they are now, and offers them.
    const settled = await panel.detail("default", skillId);
    expect(settled.instructionBody).toContain("Edited again.");
    expect(settled.reactivatable).toBe(true);
  });

  it("refreshes the loaded skills once approved files apply, so every reader has the new instructions", async () => {
    const { harness, loader, write, listed, skillId } = await loaderInstall();
    await listed();
    write("Edited version.");
    expect(await listed()).toMatchObject({ lifecycleState: "candidate", callable: false });
    expect(loader.list()[0]?.instructionBody).toContain("Approved version.");

    const { approvalId } = (await requestReactivation(harness, skillId)).pendingApproval;
    approve(harness, approvalId);
    await harness.service.executeApprovedSkillLifecycleMutation({ approvalId });

    expect(loader.list()[0]?.instructionBody).toContain("Edited version.");
    const applied = await listed();
    expect(applied).toMatchObject({ lifecycleState: "approved", callable: true });
    expect(applied?.instructionBody).toContain("Edited version.");
  });

  it("still reports applied files when the realtime notice after the commit fails", async () => {
    const skillId = "workspace:meeting-notes";
    const dir = skillDir();
    const publishRealtime = vi.fn(async (eventType: string) => {
      if (eventType === "skill_integrity_reactivated") throw new Error("realtime is down");
    });
    const harness = createHarness({
      loadedSkills: [{ skillId, name: "Meeting notes", source: "workspace", dir }],
      host: { publishRealtime },
    });
    harness.storage.skillLifecycle.upsert(demotedRow(skillId, "workspace", dir));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    cleanups.push(() => stderr.mockRestore());
    const { approvalId } = (await requestReactivation(harness, skillId)).pendingApproval;
    approve(harness, approvalId);

    await expect(harness.service.executeApprovedSkillLifecycleMutation({ approvalId })).resolves.toMatchObject({
      disposition: "applied",
      changedCount: 1,
    });
    expect(publishRealtime).toHaveBeenCalledWith("skill_integrity_reactivated", "skills", { approvalId, skillId });
    expect(harness.storage.skillLifecycle.find(skillId)).toMatchObject({ lifecycleState: "approved" });
    const warnings = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(approvalId));
    expect(warnings).toHaveLength(1);
    expect(JSON.parse(warnings[0]!)).toMatchObject({ level: "warn", skillId, approvalId, errorName: "Error" });
  });

  it("applies through the approval's own effect once approved", async () => {
    const dir = skillDir();
    const harness = reactivationHarness(
      "workspace:meeting-notes",
      "workspace",
      dir,
      demotedRow("workspace:meeting-notes", "workspace", dir),
    );
    const { approvalId } = (await requestReactivation(harness, "workspace:meeting-notes")).pendingApproval;
    approve(harness, approvalId);
    const worker = approvalEffects(harness);

    const effect = await worker.enqueue(approvalId);
    expect(effect.payload).toMatchObject({
      action: "skill_integrity_reactivate",
      subjectKind: "skill",
      subjectId: "workspace:meeting-notes",
    });
    await worker.drain();

    const settled = harness.storage.approvalEffects.get(effect.effectId);
    expect(settled.status).toBe("completed");
    expect(settled.result).toMatchObject({ disposition: "applied", action: "skill_integrity_reactivate" });
    expect(harness.storage.skillLifecycle.find("workspace:meeting-notes")).toMatchObject({
      lifecycleState: "approved",
      trustLabel: "Project-local",
    });
  });
});

describe("retired direct mutation surface", () => {
  it("no longer exposes unapproved setSkillState/bulkSetSkillState/updateActivationPolicy branches", () => {
    const harness = createHarness();
    const surface = harness.service as unknown as Record<string, unknown>;
    expect(surface.setSkillState).toBeUndefined();
    expect(surface.bulkSetSkillState).toBeUndefined();
    expect(surface.updateActivationPolicy).toBeUndefined();
  });

  it("rejects a forged approval whose payload identity does not re-derive", async () => {
    const harness = createHarness();
    await harness.service.ensureSkillStates(["skill-alpha"]);
    const foreign = harness.storage.approvals.createDeterministicDetachedWithTtlDuration(
      {
        approvalId: "11111111-2222-3333-4444-555555555555",
        kind: "skill.lifecycle",
        riskLevel: "danger",
        payload: { skillLifecycle: { forged: true }, request: { forged: true } },
        preview: {},
      },
      60_000,
    );
    harness.storage.approvals.resolve(foreign.approval.approvalId, {
      decision: "approve",
      resolvedBy: harness.resolverId,
    });
    await expect(
      harness.service.executeApprovedSkillLifecycleMutation({ approvalId: foreign.approval.approvalId }),
    ).rejects.toThrow(/missing, foreign, malformed, or not approved/);
    expect(countRows(harness, "governed_lifecycle_events")).toBe(0);
  });
});
