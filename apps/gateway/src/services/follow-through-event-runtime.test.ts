import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createLocalAsyncStorage } from "@goatcitadel/storage";
import {
  canonicalJsonString,
  computeEffectiveChatTurnRequestMaterialSha256,
  ConflictError,
  NotFoundError,
  type CronRunExecutionToken,
} from "@goatcitadel/contracts";
import { buildCronChatAdmissionIdentity } from "./chat-autonomous-turn-service.js";
import { ChatAgentUnavailableError } from "./agent-runtime-resolver.js";
import { ScheduledChatProviderRouteError } from "./chat-feature-admission-service.js";
import { CronAutomationService } from "./gateway/cron-automation-service.js";
import { createTestCronSpecOwner } from "./gateway/cron-spec-owner.test-utils.js";
import {
  CronEventSessionRetries,
  EVENT_SESSION_BUSY_DEADLINE_MESSAGE,
  EVENT_SESSION_RETRY_DEADLINE_MS,
  EVENT_SESSION_RETRY_INITIAL_DELAY_MS,
  EVENT_SOURCE_UNAVAILABLE_MESSAGE,
  eventRetryDeadlineMessage,
} from "./gateway/cron-event-session-retry.js";
import {
  followThroughEventCursorKey,
  runFollowThroughEventSweep,
  validateFollowThroughEventSource,
} from "./follow-through-event-runtime.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";

it("marks a paused trigger for cadence and restores a mark taken immediately before a pause", () => {
  const retries = new CronEventSessionRetries();
  const runId = "trigger-run";
  retries.pause(runId, undefined, 0);
  expect(retries.isMarked(runId)).toBe(true);
  expect(retries.isWaiting(runId, EVENT_SESSION_RETRY_INITIAL_DELAY_MS - 1)).toBe(true);
  expect(retries.isWaiting(runId, EVENT_SESSION_RETRY_INITIAL_DELAY_MS)).toBe(false);
  const previous = retries.take(runId);
  expect(retries.isMarked(runId)).toBe(false);
  retries.pause(runId, previous, EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
  expect(retries.isMarked(runId)).toBe(true);
  expect(retries.take(runId)).toMatchObject({ attempts: 0, firstRefusedAt: 0 });
});

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());
const hash = (value: unknown) => createHash("sha256").update(canonicalJsonString(value)).digest("hex");
type MigratedStorage = ReturnType<typeof storages.open>;
function seedEventWake(storage: MigratedStorage, store: ReturnType<typeof createLocalAsyncStorage>) {
  const job = storage.cronJobs.upsert({
    jobId: "event-job",
    name: "Inspect a finished subagent",
    action: "agent_turn",
    enabled: true,
    schedule: "* * * * * UTC",
    actionConfig: {
      agentTurn: {
        sessionId: "s",
        prompt: "Report only a changed result",
        deliverMode: "on_notify",
        createdBy: { operatorId: "operator", authActorId: "operator", permissionProfileId: "profile", depth: 0 },
        eventWake: {
          version: 1,
          eventType: "subagent.end",
          hookId: "h",
          workspaceId: "default",
          sourceSessionId: "s",
          notBefore: "2026-11-19T00:00:00.000Z",
          timezone: "UTC",
        },
      },
    },
  });
  storage.cronJobs.bindCreatorAuthority(job.jobId, job.revision, {
    actorId: "operator",
    source: "authenticated_operator",
  });
  const event = storage.hookRuns.create(
    {
      hookId: "h",
      workspaceId: "default",
      trigger: "subagent.end",
      entityType: "chat_subagent",
      entityId: "child",
      mode: "observe",
      status: "completed",
      idempotencyKey: "event",
      attemptCount: 1,
      requestPayload: {
        parentSessionId: "s",
        childSessionId: "child",
        delegationRunId: "delegation",
        stepId: "step",
        status: "completed",
      },
      completedAt: "2026-11-19T01:00:00.000Z",
    },
    "2026-11-19T01:00:00.000Z",
  );
  const request = { content: "Inspect the supplied result" },
    admissionMaterialSha256 = hash({ version: 2, request });
  const payload = {
    version: "chat.turn.execute.v2",
    admissionId: "admission",
    sessionIncarnationId: "incarnation",
    admissionMaterialSha256,
    workspaceId: "default",
    admissionAggregateRevision: 1,
    admissionControllerGeneration: 1,
    effectiveRequestMaterialSha256: computeEffectiveChatTurnRequestMaterialSha256(admissionMaterialSha256, request),
    policyRunIdDerivation: { version: 1, kind: "durable_run_id", runId: "parent" },
    requestActor: { actorKind: "operator", actorId: "operator", authActorId: "operator" },
    sessionId: "s",
    turnId: "parent-turn",
    userMessageId: "u",
    assistantMessageId: "a",
    branchKind: "send",
    threadEventType: "message_sent",
    request,
  };
  const meta = {
      workspaceId: "default",
      origin: "operator",
      lifecycleStatus: "active",
      lifecycleIntentId: "incarnation",
    },
    message = { sessionId: "s", role: "user", actorType: "user", sourceAuthority: "operator" };
  // The parent turn is still settling when its child's subagent.end event lands.
  let activeAdmissions: Array<{ admissionKind: string; status: string }> = [
    { admissionKind: "turn_write", status: "active" },
  ];
  const listActiveAdmissions = vi.fn(async (_workspaceId: string, _sessionId: string) => activeAdmissions);
  const runtimeStorage = {
    systemSettings: store.systemSettings,
    cronJobs: store.cronJobs,
    cronRuns: store.cronRuns,
    hookRuns: store.hookRuns,
    workspaceHooks: { get: async () => ({ enabled: true, trigger: "subagent.end", mode: "observe" }) },
    chatSessionMeta: { get: async () => meta },
    sessions: { getBySessionId: async () => ({ kind: "dm" }) },
    chatDelegationRuns: { get: async () => ({ runId: "delegation", parentRunId: "parent", sessionId: "s" }) },
    chatDelegationSteps: {
      get: async () => ({
        runId: "delegation",
        stepId: "step",
        status: "completed",
        childSessionId: "child",
        finishedAt: event.completedAt,
      }),
    },
    durableRuns: { getRun: async () => ({ runId: "parent", workflowKey: "chat.turn.execute", payload }) },
    chatTurnTraces: { get: async () => ({ turnId: "parent-turn", sessionId: "s", userMessageId: "u" }) },
    chatMessages: { get: async () => message },
    sessionAutonomyPrefs: { get: async () => ({ activeHours: { start: 8, end: 22, tz: "UTC" } }) },
    sessionMutationAdmissions: { listActive: listActiveAdmissions },
  } as never;
  const setActiveAdmissions = (next: Array<{ admissionKind: string; status: string }>) => {
    activeAdmissions = next;
  };
  return { job, event, meta, message, runtimeStorage, listActiveAdmissions, setActiveAdmissions };
}
it("persists scoped progress through quiet hours and restart, retaining one canonical occurrence after an unknown outcome", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-event-wake-"));
  expect(path.dirname(path.resolve(root))).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^gc-event-wake-/u);
  const storage = storages.open({
      transcriptsDir: path.join(root, "t"),
      auditDir: path.join(root, "a"),
    }),
    store = createLocalAsyncStorage(storage);
  try {
    const { job, event, meta, message, runtimeStorage, listActiveAdmissions, setActiveAdmissions } = seedEventWake(
      storage,
      store,
    );
    const run = vi.fn(async (jobId: string, options: any) => {
      const result = await store.cronRuns.beginAdmission({
        jobId,
        admissionKey: options.admissionKey,
        scheduledFor: options.scheduledFor,
        expectedJobRevision: options.expectedRevision,
        eventSource: options.eventSource,
        trigger: "manual",
      });
      // The real owner attaches the deterministic child before returning.
      if (result.outcome === "begun")
        await store.cronRuns.attachDeterministicChild(
          { runId: result.run.runId, jobId, executionGeneration: result.run.executionGeneration },
          { childTurnId: `turn-${result.run.runId}`, childDurableRunId: `child-${result.run.runId}` },
        );
      return {
        jobId,
        runId: result.outcome === "blocked" ? result.activeRun.runId : result.run.runId,
        status: "pending" as const,
      };
    });
    const cron = { listCronJobs: () => store.cronJobs.list(), runCronJobNow: run };
    const quiet = await runFollowThroughEventSweep({
      storage: runtimeStorage,
      cron,
      isEnabled: async () => true,
      now: () => new Date("2026-11-19T02:00:00Z"),
    });
    expect(quiet).toMatchObject({ scanned: 1, queued: 0, blocked: 1 });
    expect(run).not.toHaveBeenCalled();
    expect(storage.systemSettings.get(followThroughEventCursorKey(job))).toBeUndefined();
    const busy = await runFollowThroughEventSweep({
      storage: runtimeStorage,
      cron,
      isEnabled: async () => true,
      now: () => new Date("2026-11-19T09:00:00Z"),
    });
    expect(busy).toMatchObject({ scanned: 1, queued: 0, blocked: 1 });
    expect(listActiveAdmissions).toHaveBeenCalledWith("default", "s");
    expect(run).not.toHaveBeenCalled();
    expect(storage.cronRuns.listByJob(job.jobId)).toHaveLength(0);
    expect(storage.cronJobs.get(job.jobId)?.activeRunId).toBeUndefined();
    expect(storage.systemSettings.get(followThroughEventCursorKey(job))).toBeUndefined();
    // A non-turn admission (for example a post-commit child stage) does not hold the session.
    setActiveAdmissions([{ admissionKind: "synchronous", status: "active" }]);
    const active = await runFollowThroughEventSweep({
      storage: runtimeStorage,
      cron,
      isEnabled: async () => true,
      now: () => new Date("2026-11-19T09:00:00Z"),
    });
    expect(active.queued).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
    const admitted = storage.cronRuns.listByJob(job.jobId)[0]!;
    storage.cronRuns.requireReconciliation(
      { runId: admitted.runId, jobId: admitted.jobId, executionGeneration: admitted.executionGeneration },
      { reason: "synthetic_unknown_external_send" },
    );
    const restarted = await runFollowThroughEventSweep({
      storage: runtimeStorage,
      cron,
      isEnabled: async () => true,
      now: () => new Date("2026-11-19T10:00:00Z"),
    });
    expect(restarted.scanned).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(storage.cronRuns.listByJob(job.jobId)).toHaveLength(1);
    const currentJob = storage.cronJobs.get(job.jobId)!;
    expect(await validateFollowThroughEventSource(runtimeStorage, currentJob, event)).toBe(true);
    message.sourceAuthority = "external_user";
    expect(await validateFollowThroughEventSource(runtimeStorage, currentJob, event)).toBe(false);
    message.sourceAuthority = "operator";
    meta.lifecycleStatus = "archived";
    expect(await validateFollowThroughEventSource(runtimeStorage, currentJob, event)).toBe(false);
  } finally {
    storage.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
const sessionBusy = () =>
  new ConflictError({
    code: "STATE_CONFLICT",
    message: "Session already has one active durable turn admission.",
    details: { sessionMutationAdmissionCode: "SESSION_MUTATION_TURN_ALREADY_ACTIVE" },
  });
/** A real cron owner and event sweep whose follow-up turn admission can lose the session race. */
async function seedSessionRace(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const storage = storages.open({
      transcriptsDir: path.join(root, "t"),
      auditDir: path.join(root, "a"),
    }),
    store = createLocalAsyncStorage(storage);
  const seeded = seedEventWake(storage, store);
  // The busy check passes, then an operator turn takes the session before the follow-up admits.
  seeded.setActiveAdmissions([]);
  // refusal: thrown before anything is admitted. afterCommit: thrown once the durable child is committed.
  const control: { refusal?: () => Error; afterCommit?: () => Error } = { refusal: sessionBusy };
  const agentTurn = vi.fn(async ({ cronRun }: { cronRun: CronRunExecutionToken }) => {
    if (control.refusal) throw control.refusal();
    const identity = buildCronChatAdmissionIdentity(cronRun);
    const committed = (() => {
      try {
        return storage.durableRuns.getRun(identity.durableRunId);
      } catch {
        return undefined;
      }
    })();
    // A replay of the same deterministic admission returns the committed child.
    if (!committed)
      storage.durableRuns.createRun({
        runId: identity.durableRunId,
        workflowKey: "chat.turn.execute",
        status: "queued",
        payload: { cronAdmission: identity },
        metadata: {
          cronRunId: cronRun.runId,
          cronJobId: cronRun.jobId,
          cronExecutionGeneration: cronRun.executionGeneration,
          cronAdmission: identity,
          autonomous: { profilePosture: "scheduled_restricted" },
        },
      });
    if (control.afterCommit) {
      const error = control.afterCommit();
      control.afterCommit = undefined;
      throw error;
    }
    return {
      mode: "agent_turn" as const,
      durableRunId: identity.durableRunId,
      sessionId: "s",
      turnId: identity.turnId,
      userMessageId: identity.userMessageId,
      assistantMessageId: identity.assistantMessageId,
      profilePosture: "scheduled_restricted" as const,
    };
  });
  // The owner re-validates the event's canonical source before a retry, so it reads the same seeded source.
  const source = seeded.runtimeStorage as unknown as Record<string, any>;
  const sourceTables = new Set([
    "workspaceHooks",
    "chatSessionMeta",
    "sessions",
    "chatDelegationRuns",
    "chatDelegationSteps",
    "chatTurnTraces",
    "chatMessages",
  ]);
  const ownerStorage = new Proxy(store, {
    get(target, key, receiver) {
      if (key === "durableRuns")
        return new Proxy(target.durableRuns, {
          get: (runs, member, runsReceiver) =>
            member === "getRun"
              ? async (runId: string) =>
                  runId === "parent" ? await source.durableRuns.getRun(runId) : await runs.getRun(runId)
              : Reflect.get(runs, member, runsReceiver),
        });
      if (typeof key === "string" && sourceTables.has(key)) return source[key];
      return Reflect.get(target, key, receiver);
    },
  });
  // A fresh owner stands in for a restarted Gateway: same storage, no in-process retry schedule.
  const newOwner = () =>
    new CronAutomationService({
      storage: ownerStorage,
      specOwner: createTestCronSpecOwner(storage.cronJobs),
      publishRealtime: vi.fn(),
      requireFeatureEnabled: vi.fn(),
      isFeatureEnabled: async () => false,
      runHandlers: { agentTurn } as never,
    });
  const cron = newOwner();
  // One Gateway cron tick: the cadence sweep, then the follow-through event sweep.
  const tick = async () => {
    await cron.runDueTaskCronJobs(new Date("2026-11-19T09:00:00Z"));
    return await runFollowThroughEventSweep({
      storage: seeded.runtimeStorage,
      cron,
      isEnabled: async () => true,
      now: () => new Date("2026-11-19T09:00:00Z"),
    });
  };
  const cursorKey = followThroughEventCursorKey(seeded.job);
  const eventRuns = () =>
    storage.cronRuns.listByJob(seeded.job.jobId).filter((run) => run.admissionKey === `event:${seeded.event.runId}`);
  const cursorRunId = () => storage.systemSettings.get<{ after: { runId: string } }>(cursorKey)?.value.after.runId;
  // Backoff is wall-clock: move only Date forward between ticks.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const cleanup = async () => {
    vi.useRealTimers();
    storage.close();
    await fs.rm(root, { recursive: true, force: true });
  };
  return {
    ...seeded,
    storage,
    store,
    control,
    agentTurn,
    cron,
    newOwner,
    tick,
    eventRuns,
    cursorRunId,
    advance,
    cleanup,
  };
}
it("retries an event occurrence whose turn admission lost the session race once the session is free", async () => {
  const race = await seedSessionRace("gc-event-wake-race-");
  try {
    expect(await race.tick()).toMatchObject({ queued: 0, blocked: 1 });
    expect(race.agentTurn).toHaveBeenCalledTimes(1);
    expect(race.eventRuns()).toHaveLength(1);
    expect(race.eventRuns()[0]).toMatchObject({ status: "admitting" });
    expect(race.eventRuns()[0]?.childDurableRunId).toBeUndefined();
    expect(race.cursorRunId()).toBeUndefined();

    // Inside the backoff nothing is attempted, by the cadence or by the wake.
    expect(await race.tick()).toMatchObject({ queued: 0, blocked: 1 });
    expect(race.agentTurn).toHaveBeenCalledTimes(1);

    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    expect(await race.tick()).toMatchObject({ queued: 0, blocked: 1 });
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    expect(race.cursorRunId()).toBeUndefined();

    race.control.refusal = undefined;
    // The second refusal doubled the wait.
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(3);
    expect(race.eventRuns()).toHaveLength(1);
    const admitted = race.eventRuns()[0]!;
    expect(admitted.childDurableRunId).toBeDefined();
    expect(race.cursorRunId()).toBe(race.event.runId);

    const child = race.storage.durableRuns.getRun(admitted.childDurableRunId!);
    race.storage.durableRuns.updateRun({
      runId: child.runId,
      status: "completed",
      metadata: {
        ...(child.metadata ?? {}),
        autonomousChatPostCommit: { delivery: { status: "skipped", reason: "delivery_not_configured" } },
      },
      finishedAt: new Date().toISOString(),
      expectedVersion: child.version,
    });
    await race.tick();
    expect(race.eventRuns()).toHaveLength(1);
    expect(race.eventRuns()[0]).toMatchObject({ status: "completed" });
    expect(race.storage.cronJobs.get(race.job.jobId)).toMatchObject({ activeRunId: undefined, lastRunStatus: "ok" });
    expect(race.agentTurn).toHaveBeenCalledTimes(3);
  } finally {
    await race.cleanup();
  }
});
it("settles an event occurrence whose session stays busy past the deadline and releases the job", async () => {
  const race = await seedSessionRace("gc-event-wake-deadline-");
  try {
    await race.tick();
    expect(race.eventRuns()[0]).toMatchObject({ status: "admitting" });
    // createdAt comes from the database clock, which runs slightly ahead of the frozen test Date.
    race.advance(EVENT_SESSION_RETRY_DEADLINE_MS + 60_000);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    expect(race.eventRuns()).toHaveLength(1);
    expect(race.eventRuns()[0]).toMatchObject({
      status: "failed",
      failure: { message: EVENT_SESSION_BUSY_DEADLINE_MESSAGE },
    });
    expect(race.storage.cronJobs.get(race.job.jobId)).toMatchObject({
      activeRunId: undefined,
      lastRunStatus: "failed",
    });
    expect(race.cursorRunId()).toBe(race.event.runId);
  } finally {
    await race.cleanup();
  }
});
it("settles a retried event occurrence whose source became unavailable and moves the cursor on", async () => {
  const race = await seedSessionRace("gc-event-wake-source-");
  try {
    await race.tick();
    race.message.sourceAuthority = "external_user";
    race.control.refusal = undefined;
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(1);
    expect(race.eventRuns()[0]).toMatchObject({
      status: "failed",
      failure: { message: EVENT_SOURCE_UNAVAILABLE_MESSAGE },
    });
    expect(race.storage.cronJobs.get(race.job.jobId)?.activeRunId).toBeUndefined();
    expect(race.cursorRunId()).toBe(race.event.runId);
  } finally {
    await race.cleanup();
  }
});
const leaseStale = () =>
  new ConflictError({
    code: "STATE_CONFLICT",
    message: "Session mutation request lease is stale.",
    details: { sessionMutationAdmissionCode: "SESSION_MUTATION_REQUEST_LEASE_STALE" },
  });
it("backs off a retry refused by a transient lease conflict and later admits it", async () => {
  const race = await seedSessionRace("gc-event-wake-lease-");
  try {
    await race.tick();
    race.control.refusal = leaseStale;
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    expect(await race.tick()).toMatchObject({ queued: 0, blocked: 1 });
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    expect(race.eventRuns()[0]).toMatchObject({ status: "admitting" });
    expect(race.cursorRunId()).toBeUndefined();
    race.control.refusal = undefined;
    race.advance(2 * EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(3);
    expect(race.eventRuns()[0]?.childDurableRunId).toBeDefined();
    expect(race.cursorRunId()).toBe(race.event.runId);
  } finally {
    await race.cleanup();
  }
});
it("backs off a retry that failed for an unknown reason instead of stranding it", async () => {
  const race = await seedSessionRace("gc-event-wake-unknown-");
  try {
    await race.tick();
    race.control.refusal = () => new Error("transient storage failure");
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    expect(race.eventRuns()[0]).toMatchObject({ status: "admitting" });
    expect(race.cursorRunId()).toBeUndefined();
    // The cadence re-drives it after its backoff, without waiting for a restart.
    race.control.refusal = undefined;
    race.advance(2 * EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.cron.runDueTaskCronJobs(new Date("2026-11-19T09:00:00Z"));
    expect(race.agentTurn).toHaveBeenCalledTimes(3);
    expect(race.eventRuns()[0]?.childDurableRunId).toBeDefined();
  } finally {
    await race.cleanup();
  }
});
it("never settles failed a retry whose child turn was committed before a conflict", async () => {
  const race = await seedSessionRace("gc-event-wake-committed-");
  try {
    await race.tick();
    race.control.refusal = undefined;
    race.control.afterCommit = () =>
      new ConflictError({ code: "STATE_CONFLICT", message: "Cron run child linkage changed." });
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    // The cadence retry commits the child, then hits a conflict.
    await race.cron.runDueTaskCronJobs(new Date("2026-11-19T09:00:00Z"));
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    const run = race.eventRuns()[0]!;
    expect(run.status).toBe("admitting");
    expect(race.storage.durableRuns.getRun(buildCronChatAdmissionIdentity(run as never).durableRunId)).toBeDefined();
    // The committed child, not a deadline or a failure, decides the outcome: recovery replays and attaches it.
    await race.newOwner().recoverPendingAgentTurnCronRuns();
    expect(race.agentTurn).toHaveBeenCalledTimes(3);
    expect(race.eventRuns()).toHaveLength(1);
    expect(race.eventRuns()[0]?.status).not.toBe("failed");
    expect(race.eventRuns()[0]?.childDurableRunId).toBe(buildCronChatAdmissionIdentity(run as never).durableRunId);
  } finally {
    await race.cleanup();
  }
});
it("leaves an occurrence whose retry schedule was lost to boot recovery, which re-drives it", async () => {
  const race = await seedSessionRace("gc-event-wake-restart-");
  try {
    await race.tick();
    race.control.refusal = undefined;
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    const restarted = race.newOwner();
    // A restarted owner holds no marker, so its cadence does not re-drive the admitting run.
    await restarted.runDueTaskCronJobs(new Date("2026-11-19T09:00:00Z"));
    expect(race.agentTurn).toHaveBeenCalledTimes(1);
    await restarted.recoverPendingAgentTurnCronRuns();
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    expect(race.eventRuns()).toHaveLength(1);
    expect(race.eventRuns()[0]?.childDurableRunId).toBeDefined();
  } finally {
    await race.cleanup();
  }
});
it("settles at once, with its own reason, a retry refused because a record it needs is gone", async () => {
  for (const [prefix, refusal, reason] of [
    ["gc-event-wake-notfound-", () => new NotFoundError({ entity: "Chat session", id: "s" }), "Chat session"],
    ["gc-event-wake-agent-", () => new ChatAgentUnavailableError({ message: "The agent is archived." }), "archived"],
    ["gc-event-wake-route-", () => new ScheduledChatProviderRouteError(), "could not verify its provider and model"],
  ] as const) {
    const race = await seedSessionRace(prefix);
    try {
      await race.tick();
      race.control.refusal = refusal;
      race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
      await race.tick();
      expect(race.agentTurn).toHaveBeenCalledTimes(2);
      expect(race.eventRuns()[0]).toMatchObject({ status: "failed" });
      expect(String(race.eventRuns()[0]?.failure?.message)).toContain(reason);
      expect(race.storage.cronJobs.get(race.job.jobId)).toMatchObject({
        activeRunId: undefined,
        lastRunStatus: "failed",
      });
      expect(race.cursorRunId()).toBe(race.event.runId);
    } finally {
      await race.cleanup();
    }
  }
});
it("settles a provider-route refusal on an event occurrence's first attempt with its message", async () => {
  const race = await seedSessionRace("gc-event-wake-route-first-");
  try {
    race.control.refusal = () => new ScheduledChatProviderRouteError();
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(1);
    expect(race.eventRuns()[0]).toMatchObject({
      status: "failed",
      failure: { message: new ScheduledChatProviderRouteError().message },
    });
    expect(race.storage.cronJobs.get(race.job.jobId)?.activeRunId).toBeUndefined();
  } finally {
    await race.cleanup();
  }
});
it("records why each deferred attempt waits, warns on a new cause, and names it at the deadline", async () => {
  const race = await seedSessionRace("gc-event-wake-reason-");
  const warnings: string[] = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    const line = String(chunk);
    if (line.includes("event follow-up deferred")) warnings.push(line);
    return true;
  });
  try {
    race.control.refusal = () => new Error("storage write timed out");
    await race.tick();
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(2);
    // Same cause twice: one warning. A new cause warns again.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("storage write timed out");
    const output = JSON.parse(race.storage.cronJobs.get(race.job.jobId)?.lastRunOutput ?? "{}");
    expect(output).toMatchObject({ status: "admitting", deferredReason: "storage write timed out" });
    race.control.refusal = leaseStale;
    race.advance(2 * EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    await race.tick();
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("SESSION_MUTATION_REQUEST_LEASE_STALE");
    // At the deadline the failure names the last cause.
    race.advance(EVENT_SESSION_RETRY_DEADLINE_MS + 60_000);
    await race.tick();
    expect(race.eventRuns()[0]).toMatchObject({
      status: "failed",
      failure: { message: eventRetryDeadlineMessage("Session mutation request lease is stale.") },
    });
  } finally {
    stderr.mockRestore();
    await race.cleanup();
  }
});
it("attaches a committed child in the same process after a conflict, through the wake's re-entry", async () => {
  const race = await seedSessionRace("gc-event-wake-reenter-");
  try {
    await race.tick();
    race.control.refusal = undefined;
    race.control.afterCommit = () =>
      new ConflictError({ code: "STATE_CONFLICT", message: "Cron run child linkage changed." });
    race.advance(EVENT_SESSION_RETRY_INITIAL_DELAY_MS);
    // The cadence retry commits the child and then conflicts; the wake in the same tick re-enters and attaches it.
    await race.tick();
    expect(race.agentTurn).toHaveBeenCalledTimes(3);
    const run = race.eventRuns()[0]!;
    expect(run.status).not.toBe("failed");
    expect(run.childDurableRunId).toBe(buildCronChatAdmissionIdentity(run as never).durableRunId);
    expect(race.cursorRunId()).toBe(race.event.runId);
  } finally {
    await race.cleanup();
  }
});
