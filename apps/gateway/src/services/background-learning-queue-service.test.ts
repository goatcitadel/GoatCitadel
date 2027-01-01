import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createSqliteAsyncStorage, type Storage } from "@goatcitadel/storage";
import type { BackgroundLearningReadiness, LearningReviewSource } from "@goatcitadel/contracts";
import {
  BackgroundLearningQueueService,
  type BackgroundLearningQueueDeps,
} from "./background-learning-queue-service.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const source = (index: number): LearningReviewSource => ({
  workspaceId: "default",
  sessionId: "s",
  sessionIncarnationId: "incarnation",
  controllerGeneration: 1,
  parentRunId: `parent-${index}`,
  postCommitGenerationId: `generation-${index}`,
  sourceTurnId: `turn-${index}`,
  effectExecutionId: `effect-${index}`,
  sourceHash: "a".repeat(64),
});
const ready = (): BackgroundLearningReadiness => ({
  source: { state: "ready" },
  provider: { state: "ready" },
  budget: { state: "ready" },
  memory: { state: "ready" },
  skill: { state: "disabled" },
  maintenance: { state: "disabled" },
  canExtractMemory: true,
  canDraftSkill: false,
  canEvaluateMaintenance: false,
});
function fixture() {
  const storage = storages.open();
  let now = Date.now(),
    foreground = false;
  const asynchronous = createSqliteAsyncStorage(storage);
  const extract = vi.fn(async () => [
    { kind: "preference" as const, content: "Prefer concise replies", confidence: 0.9 },
  ]);
  const propose = vi.fn(async () => ["candidate-1"]);
  const deps: BackgroundLearningQueueDeps = {
    storage: asynchronous,
    backgroundReview: {
      extractTurnMemoryFacts: extract,
      suggestTurnSkill: vi.fn(async () => ({ shouldAuthor: false })),
    },
    readiness: async () => ready(),
    readDestinations: async () => ({ memory: true, skill: false, maintenance: false }),
    estimateBudget: async () => ({
      providerId: "llamacpp",
      model: "fixture",
      pricingCatalogVersion: "fixture",
      pricingCatalogHash: "b".repeat(64),
      reservedCostUsd: 0,
      dailyCostCeilingUsd: 1,
    }),
    isSharedLocalModel: async () => true,
    hasForegroundExecution: () => foreground,
    now: () => now,
    inspectSource: async (input) => ({
      source: { ...input, sourceHash: "a".repeat(64) },
      userText: `I prefer concise replies from ${input.sourceTurnId}.`,
      assistantText: "Acknowledged.",
    }),
    sourceEffectsAreSettled: async () => true,
    proposeMemory: propose,
    readSettlement: async () => "settled",
  };
  return {
    storage,
    asynchronous,
    deps,
    extract,
    propose,
    clock: (value: number) => {
      now = value;
    },
    foreground: (value: boolean) => {
      foreground = value;
    },
    service: () => new BackgroundLearningQueueService(deps),
  };
}
it("yields embedding repair during startup, chat reservation and active turn execution", () => {
  const f = fixture();
  const service = f.service();
  const finish = service.beginLocalStartup();
  expect(service.hasForegroundWork()).toBe(true);
  finish(true);
  expect(service.hasForegroundWork()).toBe(true);
  f.clock(Date.now() + 20_000);
  expect(service.hasForegroundWork()).toBe(false);
  f.foreground(true);
  expect(service.hasForegroundWork()).toBe(true);
  f.foreground(false);
  expect(service.hasForegroundWork()).toBe(false);
});

it("holds reviews through overlapping starts and renewed Chat grace, then resumes", async () => {
  const f = fixture();
  const service = f.service();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const run = f.storage.durableRuns.getRun(f.storage.backgroundLearningJobs.get(queued.jobId)!.runId);
  const check = vi.spyOn(f.deps, "readiness");
  const now = Date.now();
  const failed = service.beginLocalStartup();
  const ready = service.beginLocalStartup();
  failed(false);
  failed(false);
  f.clock(now + 60_000);
  expect(await service.isReadyToClaim(run)).toBe(false);
  ready(true);
  f.clock(now + 74_999);
  expect(await service.isReadyToClaim(run)).toBe(false);
  service.reserveLocalChat();
  f.clock(now + 89_998);
  expect(await service.isReadyToClaim(run)).toBe(false);
  expect(check).not.toHaveBeenCalled();
  f.clock(now + 89_999);
  expect(await service.isReadyToClaim(run)).toBe(true);
  const aborted = service.beginLocalStartup();
  aborted(false);
  expect(service.localChatReserved()).toBe(false);
});

it("admits only the answered turn's commitment while learning waits out the local reservation", async () => {
  const f = fixture();
  const service = f.service();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const review = f.storage.durableRuns.getRun(f.storage.backgroundLearningJobs.get(queued.jobId)!.runId);
  const now = Date.now();
  f.clock(now);
  const ready = service.beginLocalStartup();
  service.notifyForegroundActivity("prior");
  expect(await service.isCommitmentReadyToClaim("prior", false)).toBe(false);
  ready(true);
  expect(await service.isCommitmentReadyToClaim("prior", false)).toBe(false);
  expect(await service.isCommitmentReadyToClaim(undefined, false)).toBe(false);

  service.notifyForegroundActivity("current");
  f.foreground(true); // The submitting stream holds its write lease through settlement.
  expect(await service.isCommitmentReadyToClaim("current", true)).toBe(false);
  f.clock(now + 4_000);
  expect(await service.isCommitmentReadyToClaim("current", false)).toBe(true);
  expect(await service.isCommitmentReadyToClaim("prior", false)).toBe(false);
  expect(await service.isReadyToClaim(review)).toBe(false);
  service.notifyForegroundActivity(); // A new submission takes precedence before its execution starts.
  expect(await service.isCommitmentReadyToClaim("current", false)).toBe(false);
  f.foreground(false);
  f.clock(now + 14_999);
  expect(await service.isReadyToClaim(review)).toBe(false);
  f.clock(now + 15_000);
  expect(await service.isReadyToClaim(review)).toBe(true);
  expect(await service.isCommitmentReadyToClaim("prior", false)).toBe(true);
});

it("protects a long local answer after startup grace without delaying an unrelated remote classifier", async () => {
  const f = fixture();
  const service = f.service();
  const now = Date.now();
  f.clock(now);
  service.reserveLocalChat();
  service.notifyForegroundActivity("long");
  f.clock(now + 16_000);
  expect(await service.isCommitmentReadyToClaim("prior", true)).toBe(false);
  expect(await service.isCommitmentReadyToClaim("long", true)).toBe(false);
  f.deps.isSharedLocalModel = async () => false;
  expect(await service.isCommitmentReadyToClaim("prior", true)).toBe(true);
  const pending = service.isCommitmentReadyToClaim("prior", true);
  const finish = service.beginLocalStartup();
  expect(await pending).toBe(false);
  finish(false);
});

it("defers model checks until due while allowing ineligible sources to settle", async () => {
  const f = fixture();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: false });
  const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.getRun(job.runId);
  const check = vi.spyOn(f.deps, "readiness");
  const service = f.service();
  const due = Date.parse(job.firstQueuedAt) + 30 * 60_000;
  f.clock(due - 1);
  expect(await service.isReadyToClaim(run)).toBe(false);
  expect(check).toHaveBeenLastCalledWith(expect.anything(), { sourceOnly: true });
  check.mockResolvedValueOnce({ ...ready(), source: { state: "blocked", reasonCode: "source_ineligible" } });
  expect(await service.isReadyToClaim(run)).toBe(true);
  check.mockResolvedValueOnce({ ...ready(), source: { state: "blocked", reasonCode: "autonomy_disabled" } });
  expect(await service.isReadyToClaim(run)).toBe(false);
  f.clock(due);
  expect(await service.isReadyToClaim(run)).toBe(true);
  expect(check).toHaveBeenLastCalledWith(expect.anything(), { sourceOnly: false });
});

it.each(["review", "maintenance"] as const)("settles a newly exhausted %s only under a lease", async (kind) => {
  const f = fixture();
  const service = f.service();
  const { jobId } = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind, due: true });
  const job = f.storage.backgroundLearningJobs.get(jobId)!;
  const queued = f.storage.durableRuns.getRun(job.runId);
  f.deps.readiness = async () => ({
    ...ready(),
    maintenance: { state: "ready" },
    budget: { state: "blocked", reasonCode: "budget_exhausted" },
    canExtractMemory: false,
  });
  expect(await service.isReadyToClaim(queued)).toBe(true);
  expect(f.storage.backgroundLearningJobs.get(jobId)).toEqual(job);
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await service.process(run)).toMatchObject({ disposition: "complete", reasonCode: "budget_exhausted" });
  expect(f.storage.backgroundLearningJobs.get(jobId)).toMatchObject({
    status: "cancelled",
    reasonCode: "budget_exhausted",
  });
  expect(f.extract).not.toHaveBeenCalled();
  expect(f.propose).not.toHaveBeenCalled();
});

it("leaves a daily allowance block pending and resumes when funds return", async () => {
  const f = fixture();
  const service = f.service();
  const { jobId } = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const job = f.storage.backgroundLearningJobs.get(jobId)!;
  const queued = f.storage.durableRuns.getRun(job.runId);
  f.deps.readiness = async () => ({
    ...ready(),
    budget: { state: "blocked", reasonCode: "background_budget_exhausted" },
    canExtractMemory: false,
  });
  expect(await service.isReadyToClaim(queued)).toBe(false);
  expect(f.storage.backgroundLearningJobs.get(jobId)).toEqual(job);
  f.deps.readiness = async () => ready();
  expect(await service.isReadyToClaim(queued)).toBe(true);
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await service.process(run)).toMatchObject({ disposition: "complete" });
  expect(f.extract).toHaveBeenCalledOnce();
});

it("coalesces three pending turns into one bounded extraction and replays proposals without another provider call", async () => {
  const f = fixture(),
    service = f.service();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  for (const index of [2, 3])
    f.storage.backgroundLearningJobs.enqueue({ source: source(index), kind: "review", due: false });
  const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await service.process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(f.extract).toHaveBeenCalledTimes(1);
  for (const index of [1, 2, 3]) expect(f.extract.mock.calls[0]![0]).toContain(`turn-${index}`);
  expect(f.propose).toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining([source(1), source(2), source(3)]),
    expect.anything(),
  );
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete" });
  expect(f.extract).toHaveBeenCalledTimes(1);
  expect(f.propose).toHaveBeenCalledTimes(1);
});
it("publishes proposal references only after their stage commits; an SSE outage never repeats paid work", async () => {
  const f = fixture();
  let insideTransaction = false;
  const original = f.asynchronous.runImmediateTransaction.bind(f.asynchronous);
  f.deps.storage = new Proxy(f.asynchronous, {
    get: (target, key) =>
      key === "runImmediateTransaction"
        ? async (callback: any) => {
            insideTransaction = true;
            try {
              return await original(callback);
            } finally {
              insideTransaction = false;
            }
          }
        : Reflect.get(target, key),
  });
  const notify = vi.fn(async (input: any) => {
    expect(insideTransaction).toBe(false);
    expect(f.storage.backgroundLearningJobs.get(input.jobId)!.candidateIds).toContain("candidate-1");
    throw new Error("synthetic realtime outage");
  });
  Object.assign(f.deps, { publishCommittedProposals: notify });
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!,
    run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
      runId: job.runId,
      workerId: "worker",
      leaseDurationMs: 60_000,
    })!;
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    jobId: job.jobId,
    workspaceId: "default",
    sessionId: "s",
    candidateIds: ["candidate-1"],
    skillProposalIds: [],
  });
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete" });
  expect(f.extract).toHaveBeenCalledTimes(1);
  expect(f.propose).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledTimes(1);
});
it("a rolled-back filing publishes nothing and its retry reuses the settled inference", async () => {
  const f = fixture(),
    notify = vi.fn(async () => {});
  Object.assign(f.deps, { publishCommittedProposals: notify });
  f.deps.proposeMemory = async () => {
    throw new Error("synthetic filing failure");
  };
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!,
    run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
      runId: job.runId,
      workerId: "worker",
      leaseDurationMs: 60_000,
    })!;
  await expect(f.service().process(run)).rejects.toThrow("synthetic filing failure");
  expect(notify).not.toHaveBeenCalled();
  expect(f.storage.backgroundLearningJobs.get(job.jobId)!.candidateIds).toEqual([]);
  f.deps.proposeMemory = f.propose;
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete" });
  expect(f.extract).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledTimes(1);
});
it("waits for fifteen seconds of local foreground quiet and age never overrides a live turn", async () => {
  const f = fixture(),
    service = f.service(),
    now = Date.now();
  f.clock(now);
  f.storage.durableRuns.createRun({
    runId: "foreground",
    workflowKey: "chat.turn.execute",
    status: "completed",
    now: new Date(now).toISOString(),
  });
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.getRun(job.runId);
  expect(await service.isReadyToClaim(run)).toBe(false);
  f.clock(now + 14999);
  expect(await service.isReadyToClaim(run)).toBe(false);
  f.clock(now + 15000);
  expect(await service.isReadyToClaim(run)).toBe(true);
  f.foreground(true);
  f.clock(now + 31 * 60_000);
  expect(await service.isReadyToClaim(run)).toBe(false);
  expect(f.extract).not.toHaveBeenCalled();
});
it("foreground_preemption_does_not_retry_an_unknown_paid_dispatch", async () => {
  const f = fixture(),
    service = f.service();
  f.deps.readSettlement = async () => "unknown";
  f.deps.backgroundReview.extractTurnMemoryFacts = vi.fn(async (_user, _assistant, signal) => {
    service.notifyForegroundActivity();
    signal!.throwIfAborted();
    return [];
  });
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await service.process(run)).toMatchObject({
    disposition: "deferred",
    reasonCode: "usage_reconciliation_required",
  });
  expect(f.storage.backgroundLearningJobs.get(job.jobId)!.status).toBe("awaiting_reconciliation");
  expect(await f.service().isReadyToClaim(run)).toBe(false);
  expect(await f.service().process(run)).toMatchObject({
    disposition: "deferred",
    reasonCode: "usage_reconciliation_required",
  });
  expect(f.deps.backgroundReview.extractTurnMemoryFacts).toHaveBeenCalledTimes(1);
  expect(f.propose).not.toHaveBeenCalled();
});
it("learns from a turn with a very long answer, and from its neighbors", async () => {
  const f = fixture(),
    queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  for (const index of [2, 3])
    f.storage.backgroundLearningJobs.enqueue({ source: source(index), kind: "review", due: false });
  f.deps.inspectSource = async (identity) => ({
    source: { ...identity, sourceHash: "a".repeat(64) },
    userText: `I prefer pnpm, said in ${identity.sourceTurnId}.`,
    assistantText: identity.sourceTurnId === "turn-2" ? "A long explanation. ".repeat(2000) : "Completed",
  });
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: f.storage.backgroundLearningJobs.get(queued.jobId)!.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  for (let restart = 0; restart < 6; restart++) {
    if ((await f.service().process(run)).disposition === "complete") break;
  }
  const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  expect(job.status).toBe("completed");
  expect(job.sourceDispositions ?? []).toEqual([]);
  for (const index of [1, 2, 3])
    expect(f.extract.mock.calls.map((call) => String(call[0])).join("\n")).toContain(`said in turn-${index}.`);
  for (const [userText, assistantText] of f.extract.mock.calls as unknown as [string, string][])
    expect(userText.length + assistantText.length).toBeLessThanOrEqual(7200);
});
it.each([
  ["changed", "source_changed"],
  ["oversized", "source_size_limit"],
])("records a coalesced source that is %s and drains valid neighbors across service restarts", async (kind, reason) => {
  const f = fixture(),
    queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  for (const index of [2, 3])
    f.storage.backgroundLearningJobs.enqueue({ source: source(index), kind: "review", due: false });
  f.deps.inspectSource = async (identity) =>
    identity.sourceTurnId === "turn-2" && kind === "changed"
      ? undefined
      : {
          source: { ...identity, sourceHash: "a".repeat(64) },
          userText:
            identity.sourceTurnId === "turn-2"
              ? "ordinary evidence ".repeat(600)
              : `Valid evidence ${identity.sourceTurnId}`,
          assistantText: "Completed",
        };
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: f.storage.backgroundLearningJobs.get(queued.jobId)!.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  for (let restart = 0; restart < 6; restart++) {
    if ((await f.service().process(run)).disposition === "complete") break;
  }
  const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  expect(job.status).toBe("completed");
  expect(job.cursor).toBe(3);
  expect(job).toMatchObject({
    sourceDispositions: [
      expect.objectContaining({
        sourceIndex: 1,
        sourceTurnId: "turn-2",
        sourceHash: "a".repeat(64),
        reason,
      }),
    ],
  });
  expect(f.extract).toHaveBeenCalledTimes(2);
  expect(f.extract.mock.calls.map((call) => String(call[0])).join("\n")).toContain("turn-1");
  expect(f.extract.mock.calls.map((call) => String(call[0])).join("\n")).toContain("turn-3");
  expect(
    f.propose.mock.calls.flatMap((call) => (call[1] as LearningReviewSource[]).map((item) => item.sourceTurnId)),
  ).toEqual(["turn-1", "turn-3"]);
  await f.service().process(run);
  expect(f.extract).toHaveBeenCalledTimes(2);
});
it("reclaims an older oversized-source deferral", async () => {
  const f = fixture(),
    queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: f.storage.backgroundLearningJobs.get(queued.jobId)!.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  const claim = { runId: run.runId, leaseOwnerId: run.leaseOwnerId! },
    frozen = f.storage.backgroundLearningJobs.freeze(queued.jobId, claim);
  f.storage.backgroundLearningJobs.defer(queued.jobId, claim, frozen.revision, "source_requires_expansion");
  f.deps.inspectSource = async (identity) => ({
    source: { ...identity, sourceHash: "a".repeat(64) },
    userText: "ordinary evidence ".repeat(600),
    assistantText: "Completed",
  });
  expect(await f.service().isReadyToClaim(run)).toBe(true);
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete", reasonCode: "source_size_limit" });
  expect(f.extract).not.toHaveBeenCalled();
});
it.each(["turn-1", "turn-2"])(
  "discards settled output from a changed %s batch before separately reviewing its valid neighbor",
  async (staleTurn) => {
    const f = fixture(),
      queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
    f.storage.backgroundLearningJobs.enqueue({ source: source(2), kind: "review", due: false });
    let destination = true,
      changed = false,
      calls = 0;
    f.deps.readDestinations = async () => ({ memory: destination, skill: false, maintenance: false });
    f.extract.mockImplementation(async () => {
      if (++calls === 1) destination = false;
      return [{ kind: "preference", content: "Prefer concise replies", confidence: 0.9 }];
    });
    const inspect = f.deps.inspectSource;
    f.deps.inspectSource = async (identity) =>
      changed && identity.sourceTurnId === staleTurn ? undefined : inspect(identity);
    const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
      runId: f.storage.backgroundLearningJobs.get(queued.jobId)!.runId,
      workerId: "worker",
      leaseDurationMs: 60_000,
    })!;
    expect(await f.service().process(run)).toMatchObject({ disposition: "deferred", reasonCode: "learning_not_ready" });
    const operation = f.storage.backgroundLearningJobs.get(queued.jobId)!.operation!;
    expect(operation.status).toBe("settled");
    destination = true;
    changed = true;
    for (let restart = 0; restart < 8; restart++) {
      if ((await f.service().process(run)).disposition === "complete") break;
    }
    const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
    expect(job.status).toBe("completed");
    expect(job.discardedBatches).toContainEqual(
      expect.objectContaining({
        from: 0,
        through: 2,
        operationId: operation.operationId,
        reason: "source_batch_changed",
      }),
    );
    expect(job.sourceDispositions).toContainEqual(
      expect.objectContaining({ sourceTurnId: staleTurn, reason: "source_changed" }),
    );
    expect(
      f.propose.mock.calls.flatMap((call) => (call[1] as LearningReviewSource[]).map((item) => item.sourceTurnId)),
    ).toEqual([staleTurn === "turn-1" ? "turn-2" : "turn-1"]);
    expect(f.extract).toHaveBeenCalledTimes(2);
    await f.service().process(run);
    expect(f.extract).toHaveBeenCalledTimes(2);
  },
);
it("cancels changed sources and holds disabled destinations without model dispatch", async () => {
  const f = fixture(),
    service = f.service(),
    queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  f.deps.readiness = async () => ({ ...ready(), canExtractMemory: false });
  expect(await service.isReadyToClaim(f.storage.durableRuns.getRun(job.runId))).toBe(false);
  f.deps.readiness = async () => ready();
  f.deps.inspectSource = async () => undefined;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await service.process(run)).toMatchObject({ disposition: "complete", reasonCode: "source_changed" });
  expect(f.extract).not.toHaveBeenCalled();
  expect(f.propose).not.toHaveBeenCalled();
});

it("retains inactive extraction output while usage is unknown and reuses it after accounting reconciliation", async () => {
  const f = fixture();
  let settlement: "unknown" | "settled" = "unknown";
  f.deps.readSettlement = async () => settlement;
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await f.service().process(run)).toMatchObject({
    disposition: "deferred",
    reasonCode: "usage_reconciliation_required",
  });
  expect(f.storage.backgroundLearningJobs.get(job.jobId)!.operation?.result).toHaveProperty("facts");
  expect(f.propose).not.toHaveBeenCalled();
  settlement = "settled";
  f.deps.readiness = async () => ({
    ...ready(),
    budget: { state: "blocked", reasonCode: "budget_exhausted" },
    canExtractMemory: false,
  });
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(f.extract).toHaveBeenCalledTimes(1);
  expect(f.propose).toHaveBeenCalledTimes(1);
});

it("files an already settled proposal when the last model call consumed the remaining budget", async () => {
  const f = fixture();
  f.deps.backgroundReview.extractTurnMemoryFacts = vi.fn(async () => {
    f.deps.readiness = async () => ({
      ...ready(),
      budget: { state: "blocked", reasonCode: "budget_exhausted" },
      canExtractMemory: false,
    });
    return [{ kind: "preference" as const, content: "Prefer concise replies", confidence: 0.9 }];
  });
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(f.propose).toHaveBeenCalledTimes(1);
});

let usageRows = 0;
/** A canonical local-model attempt row: zero-cost providers record cost 0. */
function recordLocalUsage(
  storage: Storage,
  operationId: string,
  row: { outcome: "succeeded" | "failed_after_usage" | "cancelled"; inputTokens?: number; outputTokens?: number },
): void {
  usageRows += 1;
  storage.db
    .prepare(
      `INSERT INTO model_usage_events (event_id,idempotency_key,source,call_kind,operation_id,dispatch_generation,dispatch_owner_id,dispatch_lease_expires_at,started_at,transport_status,terminal_outcome,input_tokens,output_tokens,cost_usd) VALUES (?,?,'manual_test','utility',?,'generation','owner',?,?,'accepted',?,?,?,0)`,
    )
    .run(
      `learning-usage-${usageRows}`,
      `learning-usage-key-${usageRows}`,
      operationId,
      new Date(Date.now() + 600_000).toISOString(),
      new Date(Date.now() + usageRows).toISOString(),
      row.outcome,
      row.inputTokens ?? null,
      row.outputTokens ?? null,
    );
}

it("retries a learning model call that failed without usage instead of parking it for reconciliation", async () => {
  const f = fixture();
  delete f.deps.readSettlement;
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  const attempts = [
    { usage: { outcome: "failed_after_usage" as const }, facts: [] },
    {
      usage: { outcome: "succeeded" as const, inputTokens: 90, outputTokens: 20 },
      facts: [{ kind: "preference" as const, content: "Prefer concise replies", confidence: 0.9 }],
    },
  ];
  f.extract.mockImplementation(async () => {
    const attempt = attempts.shift()!;
    const operationId = f.storage.backgroundLearningJobs.get(job.jobId)!.operation!.operationId;
    recordLocalUsage(f.storage, operationId, attempt.usage);
    return attempt.facts;
  });
  expect(await f.service().process(run)).toMatchObject({
    disposition: "deferred",
    reasonCode: "learning_model_failed",
  });
  const retrying = f.storage.backgroundLearningJobs.get(job.jobId)!;
  expect(retrying).toMatchObject({ status: "running", dispatchGeneration: 1 });
  expect(retrying.operation).toBeUndefined();
  expect(await f.service().isReadyToClaim(run)).toBe(true);
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(f.extract).toHaveBeenCalledTimes(2);
  expect(f.propose).toHaveBeenCalledTimes(1);
});

it("releases a job parked for reconciliation once its usage proves the call used nothing", async () => {
  const f = fixture();
  delete f.deps.readSettlement;
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true });
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: f.storage.backgroundLearningJobs.get(queued.jobId)!.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  const claim = { runId: run.runId, leaseOwnerId: run.leaseOwnerId! };
  let job = f.storage.backgroundLearningJobs.freeze(queued.jobId, claim);
  job = f.storage.backgroundLearningJobs.beginDispatch(
    job.jobId,
    claim,
    { operationId: "preempted-call", stage: "memory", from: 0, through: 1 },
    job.revision,
  )!;
  recordLocalUsage(f.storage, "preempted-call", { outcome: "cancelled" });
  // How a failed call was parked before usage settlement could prove "failed".
  job = f.storage.backgroundLearningJobs.settleDispatch(job.jobId, claim, job.revision, "unknown", { facts: [] });
  expect(job.status).toBe("awaiting_reconciliation");
  expect(await f.service().isReadyToClaim(run)).toBe(true);
  f.extract.mockImplementation(async () => {
    const operationId = f.storage.backgroundLearningJobs.get(job.jobId)!.operation!.operationId;
    recordLocalUsage(f.storage, operationId, { outcome: "succeeded", inputTokens: 90, outputTokens: 20 });
    return [{ kind: "preference" as const, content: "Prefer concise replies", confidence: 0.9 }];
  });
  const result = await f.service().process(run);
  expect(result).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(result.reasonCode).not.toBe("usage_reconciliation_required");
  expect(f.extract).toHaveBeenCalledTimes(1);
});

it("cancels a job after three counted model failures and reports it complete", async () => {
  const f = fixture();
  delete f.deps.readSettlement;
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  f.extract.mockImplementation(async () => {
    const operationId = f.storage.backgroundLearningJobs.get(job.jobId)!.operation!.operationId;
    recordLocalUsage(f.storage, operationId, { outcome: "failed_after_usage" });
    return [];
  });
  const outcomes = [];
  for (let attempt = 0; attempt < 3; attempt++) outcomes.push(await f.service().process(run));
  expect(outcomes.map((item) => [item.disposition, item.reasonCode])).toEqual([
    ["deferred", "learning_model_failed"],
    ["deferred", "learning_model_failed"],
    ["complete", "learning_model_failed"],
  ]);
  expect(f.storage.backgroundLearningJobs.get(job.jobId)).toMatchObject({
    status: "cancelled",
    reasonCode: "learning_model_failed",
    dispatchFailures: 3,
  });
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete" });
  expect(f.extract).toHaveBeenCalledTimes(3);
  expect(f.propose).not.toHaveBeenCalled();
});

it("does not count preempted dispatches as model failures", async () => {
  const f = fixture();
  delete f.deps.readSettlement;
  const service = f.service(),
    worker = new AbortController();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  // Foreground Chat, then the worker's own shutdown signal, then Chat again.
  const preemptions = [
    () => service.notifyForegroundActivity(),
    () => worker.abort(new Error("Worker is stopping.")),
    () => service.notifyForegroundActivity(),
  ];
  f.extract.mockImplementation(async () => {
    const operationId = f.storage.backgroundLearningJobs.get(job.jobId)!.operation!.operationId;
    const preempt = preemptions.shift();
    if (!preempt) {
      recordLocalUsage(f.storage, operationId, { outcome: "succeeded", inputTokens: 90, outputTokens: 20 });
      return [{ kind: "preference" as const, content: "Prefer concise replies", confidence: 0.9 }];
    }
    preempt();
    recordLocalUsage(f.storage, operationId, { outcome: "cancelled" });
    // The review service swallows the abort and returns no facts.
    return [];
  });
  for (let attempt = 0; attempt < 3; attempt++)
    expect(await service.process(run, attempt === 1 ? worker.signal : undefined)).toMatchObject({
      disposition: "deferred",
      reasonCode: "dispatch_preempted",
    });
  const preempted = f.storage.backgroundLearningJobs.get(job.jobId)!;
  expect(preempted).toMatchObject({ status: "running", dispatchGeneration: 3 });
  expect(preempted.dispatchFailures).toBeUndefined();
  expect(preempted.operation).toBeUndefined();
  expect(await service.process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(f.extract).toHaveBeenCalledTimes(4);
});

/** Durable runtime abort reasons are matched by name, as the runtime defines them. */
const durableAbort = (name: string) => Object.assign(new Error(`${name} fixture`), { name });

it("counts a durable workflow timeout as a model failure", async () => {
  const f = fixture();
  delete f.deps.readSettlement;
  const service = f.service();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  let step = new AbortController();
  f.extract.mockImplementation(async () => {
    const operationId = f.storage.backgroundLearningJobs.get(job.jobId)!.operation!.operationId;
    step.abort(durableAbort("DurableWorkflowTimeoutError"));
    recordLocalUsage(f.storage, operationId, { outcome: "cancelled" });
    return [];
  });
  const outcomes = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    step = new AbortController();
    outcomes.push(await service.process(run, step.signal));
  }
  expect(outcomes.map((item) => [item.disposition, item.reasonCode])).toEqual([
    ["deferred", "learning_model_failed"],
    ["deferred", "learning_model_failed"],
    ["complete", "learning_model_failed"],
  ]);
  expect(f.storage.backgroundLearningJobs.get(job.jobId)).toMatchObject({
    status: "cancelled",
    reasonCode: "learning_model_failed",
    dispatchFailures: 3,
  });
});

it("does not count worker interruption, pause, cancel or a foreground preemption that beats a timeout", async () => {
  const f = fixture();
  delete f.deps.readSettlement;
  const service = f.service();
  const queued = f.storage.backgroundLearningJobs.enqueue({ source: source(1), kind: "review", due: true }),
    job = f.storage.backgroundLearningJobs.get(queued.jobId)!;
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: job.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  let step = new AbortController();
  const stops = [
    () => step.abort(durableAbort("DurableWorkerInterruptionError")),
    () => step.abort(durableAbort("DurableRunPausedError")),
    () => step.abort(durableAbort("DurableRunCancelledError")),
    () => {
      service.notifyForegroundActivity();
      step.abort(durableAbort("DurableWorkflowTimeoutError"));
    },
  ];
  f.extract.mockImplementation(async () => {
    const operationId = f.storage.backgroundLearningJobs.get(job.jobId)!.operation!.operationId;
    const stop = stops.shift();
    if (!stop) {
      recordLocalUsage(f.storage, operationId, { outcome: "succeeded", inputTokens: 90, outputTokens: 20 });
      return [{ kind: "preference" as const, content: "Prefer concise replies", confidence: 0.9 }];
    }
    stop();
    recordLocalUsage(f.storage, operationId, { outcome: "cancelled" });
    return [];
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    step = new AbortController();
    expect(await service.process(run, step.signal)).toMatchObject({
      disposition: "deferred",
      reasonCode: "dispatch_preempted",
    });
  }
  const stopped = f.storage.backgroundLearningJobs.get(job.jobId)!;
  expect(stopped).toMatchObject({ status: "running", dispatchGeneration: 4 });
  expect(stopped.dispatchFailures).toBeUndefined();
  expect(await service.process(run)).toMatchObject({ disposition: "complete", candidateIds: ["candidate-1"] });
  expect(f.extract).toHaveBeenCalledTimes(5);
});

it("offers the review the learned skills its turns used, holds budget for them and files the improvement", async () => {
  const f = fixture();
  const skill = { candidateId: "c1", versionId: "v1", markdown: "# Skill" };
  const improves = { candidateId: "c1", versionId: "v1", reason: "Totals first." };
  const suggestion = { shouldAuthor: true, summary: "Totals first.", draftMarkdown: "# Better", improves };
  const readImprovableSkills = vi.fn(async () => [skill]);
  const estimateBudget = vi.fn(f.deps.estimateBudget);
  const suggestTurnSkill = vi.fn(async () => suggestion);
  const proposeSkill = vi.fn(async () => ["proposal-1"]);
  Object.assign(f.deps, {
    readImprovableSkills,
    estimateBudget,
    proposeSkill,
    backgroundReview: { ...f.deps.backgroundReview, suggestTurnSkill },
    readiness: async () => ({ ...ready(), skill: { state: "ready" }, canDraftSkill: true }),
    readDestinations: async () => ({ memory: false, skill: true, maintenance: false }),
  });
  const queued = f.storage.backgroundLearningJobs.enqueue({
    source: source(1),
    kind: "review",
    destinations: ["skill"],
    due: true,
  });
  const run = f.storage.durableRuns.tryClaimQueuedRunWithDatabaseClock({
    runId: f.storage.backgroundLearningJobs.get(queued.jobId)!.runId,
    workerId: "worker",
    leaseDurationMs: 60_000,
  })!;
  expect(await f.service().process(run)).toMatchObject({ disposition: "complete", skillProposalIds: ["proposal-1"] });
  expect(readImprovableSkills).toHaveBeenCalledWith({ workspaceId: "default", sources: [source(1)] });
  expect(estimateBudget).toHaveBeenCalledWith(expect.objectContaining({ stage: "skill", improvable: [skill] }));
  expect(suggestTurnSkill).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(String),
    expect.anything(),
    expect.anything(),
    [skill],
  );
  expect(proposeSkill).toHaveBeenCalledWith(expect.anything(), [source(1)], suggestion);
});
