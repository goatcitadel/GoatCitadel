import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalAsyncStorage, Storage } from "@goatcitadel/storage";
import type { ImprovementCandidateReviewInput, ImprovementCandidateReviewPrecondition } from "@goatcitadel/contracts";
import {
  ImprovementService,
  type ImprovementServiceCallbacks,
  type ImprovementServiceContext,
} from "./improvement-service.js";

interface Harness {
  rootDir: string;
  storage: Storage;
  service: ImprovementService;
  published: Array<{ channel: string; topic: string; payload: Record<string, unknown> }>;
}

const harnesses: Harness[] = [];
const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stopScheduler();
    harness.storage.close();
    fsSync.rmSync(harness.rootDir, { recursive: true, force: true });
  }
});

describe("ImprovementService loop38 curator lifecycle behavior", () => {
  it("lists curator review items, rejects candidates, and clears existing suppression", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "reject");
    await harness.service.snoozeImprovementCandidate(candidate.candidateId, {
      actorId: "operator-a",
      snoozeUntil: "2026-05-20T00:00:00.000Z",
      reason: "temporarily suppress before explicit rejection",
    });

    const rejected = await harness.service.rejectImprovementCandidate(candidate.candidateId, {
      actorId: "operator-b",
      reason: "not worth applying",
    });
    const detail = await harness.service.getImprovementCandidateDetail(candidate.candidateId);

    expect(rejected).toMatchObject({
      action: "reject",
      status: "rejected",
      mutationApplied: false,
    });
    expect(detail.candidate).toMatchObject({
      status: "rejected",
      suppressionUntil: undefined,
    });
    expect(
      (await harness.service.listCuratorReviewItems({ limit: 20 })).items.map((item) => item.candidate.candidateId),
    ).not.toContain(candidate.candidateId);
    expect(await harness.service.getCuratorReviewItem(candidate.candidateId)).toMatchObject({
      candidate: expect.objectContaining({
        candidateId: candidate.candidateId,
        status: "rejected",
      }),
      mutationApplied: false,
    });
    expect(
      (await harness.service.listImprovementSignals(20)).some(
        (signal) =>
          signal.signalKind === "candidate_rejected" &&
          signal.metadata.candidateId === candidate.candidateId &&
          signal.metadata.actorId === "operator-b",
      ),
    ).toBe(true);
  });

  it("puts a suggestion off without deciding it, for a week when no date is given", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "snooze");

    const before = Date.now();
    const snoozed = await harness.service.snoozeImprovementCandidate(candidate.candidateId, {
      actorId: "operator-snooze",
      reason: "wait for next benchmark",
    });
    const after = Date.now();
    const detail = await harness.service.getImprovementCandidateDetail(candidate.candidateId);

    expect(snoozed).toMatchObject({
      action: "snooze",
      status: "snoozed",
      mutationApplied: false,
    });
    expect(detail.candidate.status).toBe(candidate.status);
    expect(detail.candidate.status).toBe("ready_for_approval");
    expect(snoozed.review.actionStatuses).toMatchObject({ approve: "ready", reject: "ready" });
    const comesBack = Date.parse(detail.candidate.suppressionUntil ?? "");
    expect(comesBack).toBeGreaterThanOrEqual(before + 7 * DAY_MS);
    expect(comesBack).toBeLessThanOrEqual(after + 7 * DAY_MS);
    expect(snoozed.review.reminderAt).toBe(detail.candidate.suppressionUntil);
    expect(
      (await harness.service.listImprovementSignals(20)).some(
        (signal) =>
          signal.signalKind === "candidate_snoozed" &&
          signal.metadata.candidateId === candidate.candidateId &&
          signal.metadata.actorId === "operator-snooze",
      ),
    ).toBe(true);
  });

  it("ends the reminder when the suggestion is decided", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "snooze-then-keep");
    await harness.service.snoozeImprovementCandidate(candidate.candidateId, { snoozeUntil: inDays(7) });

    const kept = await harness.service.approveImprovementCandidate(candidate.candidateId, { actorId: "operator" });

    expect(kept.review.candidate.status).toBe("approved");
    expect(kept.review.candidate.suppressionUntil).toBeUndefined();
    expect(kept.review.reminderAt).toBeUndefined();
  });

  it.each([
    ["kept", "approved"],
    ["discarded", "rejected"],
  ] as const)("doesn't put off a suggestion that somebody %s meanwhile", async (decision, status) => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, decision);
    const decided =
      decision === "kept"
        ? await harness.service.approveImprovementCandidate(candidate.candidateId, { actorId: "operator" })
        : await harness.service.rejectImprovementCandidate(candidate.candidateId, { actorId: "operator" });

    expect(decided.review.actionStatuses.snooze).toBe("blocked");
    await expect(
      harness.service.snoozeImprovementCandidate(candidate.candidateId, { snoozeUntil: inDays(7) }),
    ).rejects.toMatchObject({ code: "WRITE_CONFLICT" });

    const saved = await harness.service.getImprovementCandidateDetail(candidate.candidateId);
    expect(saved.candidate).toMatchObject({ status, suppressionUntil: undefined });
    expect(await signalsOf(harness, "candidate_snoozed")).toEqual([]);
  });

  it("records each time a suggestion is put off, until when and why", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "again-and-again");
    const [monday, tuesday] = [inDays(3), inDays(4)];

    const putOff = [
      { snoozeUntil: monday, reason: "first look" },
      { snoozeUntil: tuesday, reason: "not ready" },
      // Back to a date that was already chosen once.
      { snoozeUntil: monday, reason: "earlier after all" },
    ];
    for (const input of putOff) await harness.service.snoozeImprovementCandidate(candidate.candidateId, input);

    const records = (await signalsOf(harness, "candidate_snoozed")).map(({ metadata }) => ({
      snoozeUntil: metadata.snoozeUntil,
      reason: metadata.reason,
    }));
    expect(records).toHaveLength(3);
    expect(records).toEqual(expect.arrayContaining(putOff));
    const deliveries = harness.published.filter(({ channel }) => channel === "improvement_candidate_snoozed");
    expect(new Set(deliveries.map(({ payload }) => payload.signalId)).size).toBe(3);
  });

  it("adds what it finds after the date to the same suggestion", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "comes-back");
    await harness.service.snoozeImprovementCandidate(candidate.candidateId, { snoozeUntil: inDays(-1) });

    await harness.service.recordPromptLabRegressionCompletionSignal({
      regressionRunId: "regression-loop38-comes-back-again",
      packId: "pack-routing",
      capability: "provider-balance-comes-back",
      scoreDelta: -0.6,
      passDelta: -0.2,
      latencyDeltaMs: 35,
    });

    const sameTarget = (await harness.service.listImprovementCandidates(20, "prompt-lab")).filter(
      (item) => item.targetKey === candidate.targetKey,
    );
    expect(sameTarget.map((item) => item.candidateId)).toEqual([candidate.candidateId]);
    expect(sameTarget[0]?.supportingSignalCount).toBeGreaterThan(candidate.supportingSignalCount);
  });
});

describe("ImprovementService reviewed decision bindings", () => {
  it.each([
    ["approve", "approved"],
    ["reject", "rejected"],
    ["snooze", "snoozed"],
  ] as const)("binds %s to the owner-authored workspace and revision", async (action, status) => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, `bound-${action}`);
    const review = await harness.service.getCuratorReviewItem(candidate.candidateId);
    expect(review.reviewPrecondition).toEqual({
      workspaceId: candidate.workspaceId,
      expectedStatus: candidate.status,
      expectedRevisionId: review.currentRevision?.revisionId,
      expectedChangeHash: review.currentRevision?.changeHash,
    });
    const result = await decide(harness.service, action, candidate.candidateId, {
      reviewPrecondition: review.reviewPrecondition,
    });
    expect(result.status).toBe(status);
    expect(result.review.currentRevision?.changeHash).toBe(review.currentRevision?.changeHash);
    expect(result.mutationApplied).toBe(false);
  });

  it.each([
    ["approve", "candidate_approved"],
    ["reject", "candidate_rejected"],
    ["snooze", "candidate_snoozed"],
  ] as const)(
    "refuses stale or foreign %s review bindings without changing the candidate",
    async (action, signalKind) => {
      const harness = await createHarness();
      const candidate = await createRoutingCandidate(harness.service, `stale-${action}`);
      const review = await harness.service.getCuratorReviewItem(candidate.candidateId);
      const binding = review.reviewPrecondition!;
      const changed: Partial<ImprovementCandidateReviewPrecondition>[] = [
        { workspaceId: "foreign-workspace" },
        { expectedStatus: "proposed" },
        { expectedRevisionId: "old-revision" },
        { expectedChangeHash: "old-hash" },
      ];
      for (const mismatch of changed) {
        const input = { reviewPrecondition: { ...binding, ...mismatch } };
        await expect(decide(harness.service, action, candidate.candidateId, input)).rejects.toMatchObject({
          code: "WRITE_CONFLICT",
        });
        expect((await harness.service.getCuratorReviewItem(candidate.candidateId)).candidate).toEqual(review.candidate);
      }
      expect(await signalsOf(harness, signalKind)).toHaveLength(0);
    },
  );

  it("serializes concurrent decisions so the second reviewed status cannot overwrite the first", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "concurrent-review");
    const review = await harness.service.getCuratorReviewItem(candidate.candidateId);
    const input = { reviewPrecondition: review.reviewPrecondition };
    const attempts = await Promise.allSettled([
      harness.service.approveImprovementCandidate(candidate.candidateId, input),
      harness.service.rejectImprovementCandidate(candidate.candidateId, input),
    ]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const conflict = attempts.find((result) => result.status === "rejected");
    expect(conflict && conflict.status === "rejected" ? conflict.reason : undefined).toMatchObject({
      code: "WRITE_CONFLICT",
    });
    const saved = await harness.service.getCuratorReviewItem(candidate.candidateId);
    expect(saved.candidate.status).toBe("approved");
    expect(
      (await harness.service.listImprovementSignals(100)).filter((signal) =>
        ["candidate_approved", "candidate_rejected"].includes(signal.signalKind),
      ),
    ).toHaveLength(1);
  });

  it("allows an explicitly bound rejection of a candidate with no revision", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "without-revision");
    harness.storage.db
      .prepare("UPDATE improvement_candidates SET current_revision_id = NULL WHERE candidate_id = ?")
      .run(candidate.candidateId);
    const review = await harness.service.getCuratorReviewItem(candidate.candidateId);
    expect(review.reviewPrecondition).toMatchObject({ expectedRevisionId: null, expectedChangeHash: null });
    expect(
      await harness.service.rejectImprovementCandidate(candidate.candidateId, {
        reviewPrecondition: review.reviewPrecondition,
      }),
    ).toMatchObject({ status: "rejected" });
  });

  it("requires the passed evaluation hash to match the approved revision", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "evaluation-hash");
    harness.storage.db
      .prepare("UPDATE improvement_evaluations SET change_hash = 'wrong-hash' WHERE candidate_id = ?")
      .run(candidate.candidateId);
    const before = await harness.service.getCuratorReviewItem(candidate.candidateId);
    expect(before.actionStatuses.approve).toBe("blocked");
    expect(before.disabledReasons.approve).toMatch(/must pass validation/);
    await expect(
      harness.service.approveImprovementCandidate(candidate.candidateId, {
        reviewPrecondition: before.reviewPrecondition,
      }),
    ).rejects.toThrow(/must pass validation/);
    expect((await harness.service.getCuratorReviewItem(candidate.candidateId)).candidate).toEqual(before.candidate);
  });

  it.each([
    ["approve", "review", "approved", "approved"],
    ["approve", "audit", "approved", "approved"],
    ["reject", "review", "rejected", "rejected"],
    ["reject", "audit", "rejected", "rejected"],
    ["snooze", "review", "snoozed", "ready_for_approval"],
    ["snooze", "audit", "snoozed", "ready_for_approval"],
    ["validate", "review", "validated", "ready_for_approval"],
    ["validate", "audit", "validated", "ready_for_approval"],
  ] as const)(
    "preserves the committed %s decision when %s delivery fails",
    async (action, failurePoint, status, after) => {
      const harness = await createHarness();
      const candidate = await createRoutingCandidate(harness.service, `committed-${action}-${failurePoint}`);
      if (action === "validate") {
        // Without its check, so there is one to save.
        const { db } = harness.storage;
        db.prepare("DELETE FROM improvement_evaluations WHERE candidate_id = ?").run(candidate.candidateId);
        db.prepare("UPDATE improvement_candidates SET status = 'proposed' WHERE candidate_id = ?").run(
          candidate.candidateId,
        );
      }
      const review = await harness.service.getCuratorReviewItem(candidate.candidateId);
      const cause = new Error(`${failurePoint} unavailable`);
      if (failurePoint === "review") {
        vi.spyOn(harness.service, "getCuratorReviewItem").mockRejectedValueOnce(cause);
      } else {
        vi.spyOn(harness.published, "push").mockImplementationOnce(() => {
          throw cause;
        });
      }
      const snoozeUntil = inDays(7);
      await expect(
        decide(harness.service, action, candidate.candidateId, {
          reviewPrecondition: review.reviewPrecondition,
          snoozeUntil,
        }),
      ).rejects.toMatchObject({
        name: "ImprovementCandidateDecisionPostCommitError",
        mutationCommitted: true,
        cause,
        canonicalResult: {
          candidateId: candidate.candidateId,
          workspaceId: candidate.workspaceId,
          status,
          currentRevisionId: review.currentRevision?.revisionId,
          changeHash: review.currentRevision?.changeHash,
        },
      });
      const saved = await harness.service.getImprovementCandidateDetail(candidate.candidateId);
      expect(saved.candidate.status).toBe(after);
      expect(saved.candidate.suppressionUntil).toBe(action === "snooze" ? snoozeUntil : undefined);
      expect(saved.latestEvaluation?.status).toBe("passed");
      expect(saved.currentRevision).toEqual(review.currentRevision);
    },
  );

  it("puts off a suggestion that waits for an approval, which makes it undecided again", async () => {
    const harness = await createHarness();
    const candidate = await createRoutingCandidate(harness.service, "waiting-request");
    harness.storage.db
      .prepare("UPDATE improvement_candidates SET status = 'approval_pending' WHERE candidate_id = ?")
      .run(candidate.candidateId);
    const review = await harness.service.getCuratorReviewItem(candidate.candidateId);
    expect(review.reviewPrecondition?.expectedStatus).toBe("approval_pending");

    const snoozeUntil = inDays(7);
    const result = await harness.service.snoozeImprovementCandidate(candidate.candidateId, {
      reviewPrecondition: review.reviewPrecondition,
      snoozeUntil,
    });

    expect(result.review.candidate).toMatchObject({ status: "ready_for_approval", suppressionUntil: snoozeUntil });
  });
});

function decide(
  service: ImprovementService,
  action: "approve" | "reject" | "snooze" | "validate",
  candidateId: string,
  input: ImprovementCandidateReviewInput,
) {
  if (action === "approve") return service.approveImprovementCandidate(candidateId, input);
  if (action === "reject") return service.rejectImprovementCandidate(candidateId, input);
  if (action === "snooze") return service.snoozeImprovementCandidate(candidateId, input);
  return service.validateImprovementCandidate(candidateId, input);
}

async function signalsOf(harness: Harness, signalKind: string) {
  return (await harness.service.listImprovementSignals(100)).filter((signal) => signal.signalKind === signalKind);
}

async function createHarness(): Promise<Harness> {
  const rootDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "gc-improvement-loop38-"));
  const transcriptsDir = path.join(rootDir, "transcripts");
  const auditDir = path.join(rootDir, "audit");
  fsSync.mkdirSync(transcriptsDir, { recursive: true });
  fsSync.mkdirSync(auditDir, { recursive: true });
  const storage = new Storage({
    dbPath: path.join(rootDir, "gateway.sqlite"),
    transcriptsDir,
    auditDir,
  });
  const published: Harness["published"] = [];
  const ctx: ImprovementServiceContext = {
    storage: createLocalAsyncStorage(storage),
    gatewaySql: storage.gatewaySql,
    publishRealtime: async (channel, topic, payload) => {
      published.push({ channel, topic, payload });
    },
    requireFeatureEnabled: () => undefined,
    isFeatureEnabled: () => true,
    normalizeWorkspaceId: (workspaceId?: string) => workspaceId?.trim() || "default",
  };
  const callbacks: ImprovementServiceCallbacks = {
    createApproval: vi.fn((input) => storage.approvals.create(input)),
    captureRepairPolicySnapshot: vi.fn(),
    applyRepairPolicyCandidate: vi.fn(),
    restoreRepairPolicySnapshot: vi.fn(),
    captureRoutingPolicySnapshot: vi.fn(),
    applyRoutingPolicyCandidate: vi.fn(),
    restoreRoutingPolicySnapshot: vi.fn(),
    createChatCompletion: vi.fn(),
    getPromptRunnerModelDefaults: () => ({ providerId: "mock", model: "mock-model" }),
    readTranscriptOrEmpty: vi.fn(async () => []),
    retryChatTurn: vi.fn(),
    backgroundTasks: new Set<Promise<void>>(),
    closing: false,
  } as unknown as ImprovementServiceCallbacks;
  const service = new ImprovementService(ctx, callbacks);
  await service.initialize();
  const harness: Harness = {
    rootDir,
    storage,
    service,
    published,
  };
  harnesses.push(harness);
  return harness;
}

async function createRoutingCandidate(service: ImprovementService, suffix: string) {
  await service.recordPromptLabRegressionCompletionSignal({
    regressionRunId: `regression-loop38-${suffix}`,
    packId: "pack-routing",
    capability: `provider-balance-${suffix}`,
    scoreDelta: -0.6,
    passDelta: -0.2,
    latencyDeltaMs: 35,
  });
  const candidate = (await service.listImprovementCandidates(20, "prompt-lab")).find(
    (item) => item.targetKey === `pack-routing:provider-balance-${suffix}`,
  );
  expect(candidate).toBeDefined();
  return candidate!;
}
