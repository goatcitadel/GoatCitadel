import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConflictError, GOOGLE_WORKSPACE_CATALOG_ID, type TriggerCreateResponse } from "@goatcitadel/contracts";
import Fastify from "fastify";
import { createSqliteAsyncStorage, Storage, type CronJobSpecInput } from "@goatcitadel/storage";
import {
  ConfigGenerationApplyError,
  ConfigGenerationService,
  recoverLastGoodConfigGeneration,
  type CompleteUnifiedConfigPayload,
} from "./config-generation-service.js";
import {
  CronConfigGenerationOwner,
  projectStoredCronSpecs,
  readCanonicalCronSpecs,
} from "./cron-config-generation-owner.js";
import { computeNextCronRunAt } from "./gateway/cron-automation-service.js";
import { PRIVATE_BETA_BACKUP_JOB_ID } from "./gateway/cron-job-ids.js";
import { createTriggerManagementService } from "./trigger-management-service.js";
import { gmailTriggerSettingKey } from "./gmail-trigger-poller.js";
import { triggerManagementRoutes } from "../routes/trigger-management.js";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";

const roots: string[] = [];
const stores: Storage[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const storage of stores.splice(0)) {
    storage.close();
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("CronConfigGenerationOwner", () => {
  it("commits the reviewed event binding and trigger together and rotates the key without listing it", async () => {
    const job = spec({
      action: "agent_turn",
      enabled: true,
      actionConfig: {
        agentTurn: {
          sessionId: "session",
          workspaceId: "default",
          prompt: "Review intake",
          createdBy: { operatorId: "operator", permissionProfileId: "trusted_local_power" },
        },
      },
    });
    const { root } = await createRoot([job]);
    const rawStorage = createStorage(root);
    const storage = createSqliteAsyncStorage(rawStorage);
    let failAfterTriggerCommit = false;
    const config = new ConfigGenerationService(root, undefined, {
      afterOwnerApply: () => {
        if (failAfterTriggerCommit) throw new Error("simulated finalization failure");
      },
    });
    const owner = new CronConfigGenerationOwner(config, storage);
    await owner.reconcileStartupGeneration();
    const authority = { actorId: "operator", source: "authenticated_operator" as const };
    const reviewed = await owner.updateSpec(
      job,
      (await storage.cronJobs.get(job.jobId))!.revision,
      undefined,
      authority,
    );
    const vault = new Map<string, string>();
    const accepted = vi.fn(async () => ({ outcome: "not_found" as const }));
    const service = createTriggerManagementService(
      {
        storage,
        cronConfigGenerationOwner: owner,
        secretStore: {
          setSecret: (key, value) => {
            vault.set(key, value);
          },
          deleteSecret: (key) => {
            vault.delete(key);
          },
        },
        googleWorkspaceOAuth: { resolveGmailTriggerAccess: vi.fn(), getGmailTriggerReview: vi.fn() },
      },
      accepted,
    );
    const scope = { workspaceId: "default", actorId: "operator" };
    const input = {
      kind: "webhook" as const,
      jobId: job.jobId,
      expectedJobRevision: reviewed.revision,
      dailyRunCap: 10,
    };
    const failOnce = vi.spyOn(rawStorage.triggers, "create").mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
    await expect(service.create(scope, input)).rejects.toThrow();
    expect(await storage.cronJobs.get(job.jobId)).toEqual(reviewed);
    expect(vault.size).toBe(0);
    failOnce.mockRestore();

    failAfterTriggerCommit = true;
    const server = Fastify();
    let committed: boolean | undefined;
    server.addHook("onRequest", async (request) => {
      request.authActorId = scope.actorId;
      request.mutationIdempotencyCommit = async () => {
        throw new Error("fixture claim failure");
      };
    });
    server.addHook("onResponse", async (request) => {
      committed = request.mutationCommitted;
    });
    await server.register(triggerManagementRoutes, { service, enabled: async () => true });
    let created: TriggerCreateResponse;
    try {
      const response = await server.inject({
        method: "POST",
        url: "/api/v1/workspaces/default/triggers",
        payload: { ...input, includeFields: ["ticket.id"] },
      });
      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      created = response.json<TriggerCreateResponse>();
    } finally {
      await server.close();
    }
    expect(committed).toBe(true);
    expect((await storage.triggers.get({ ...scope, triggerId: created.trigger.triggerId }))?.includeFields).toEqual([
      "ticket.id",
    ]);
    expect(config.isRuntimeOwnerReconciliationPending()).toBe(true);
    await owner.reconcileCommittedGeneration();
    await config.completeRuntimeOwnerReconciliation();
    const current = await storage.cronJobs.get(job.jobId);
    expect(current?.actionConfig?.agentTurn).toMatchObject({
      prompt: "Review intake",
      eventWake: { hookId: created.trigger.triggerId, eventType: "trigger.webhook" },
    });
    expect(current?.creatorAuthority?.actorId).toBe("operator");
    expect(created.signingSecret).toBeTruthy();
    expect(await service.list(scope)).toMatchObject({ triggers: [{ triggerId: created.trigger.triggerId }] });
    expect(JSON.stringify(await service.list(scope))).not.toContain(created.signingSecret!);
    expect((await service.list({ ...scope, actorId: "another" })).triggers).toEqual([]);
    const rotated = await service.rotate(scope, created.trigger.triggerId, created.trigger.revision);
    expect(rotated.signingSecret).not.toBe(created.signingSecret);
    expect([...vault.values()]).toEqual([rotated.signingSecret]);
    await expect(
      service.setEnabled(scope, rotated.trigger.triggerId, created.trigger.revision, false),
    ).rejects.toMatchObject({ status: 409 });
    const disabled = await service.setEnabled(scope, rotated.trigger.triggerId, rotated.trigger.revision, false);
    await expect(service.test(scope, disabled.triggerId, disabled.revision, "test-key")).rejects.toMatchObject({
      status: 409,
    });
    expect(accepted).not.toHaveBeenCalled();
    const acceptedEventId =
      "operator test " +
      createHash("sha256")
        .update(JSON.stringify([scope.actorId, "test-key"]))
        .digest("hex");
    const deliveryId = randomUUID();
    await storage.triggers.recordDelivery({
      workspaceId: scope.workspaceId,
      triggerId: disabled.triggerId,
      deliveryId,
      eventId: acceptedEventId,
      receivedAt: new Date().toISOString(),
      outcome: "rejected",
      reason: "fixture",
    });
    const replayServer = Fastify();
    const claim = vi.fn(async () => {
      throw new Error("A legacy pending transport claim would block this retry.");
    });
    replayServer.addHook("onRequest", async (request) => {
      request.authActorId = scope.actorId;
    });
    await replayServer.register(idempotencyHeaderPlugin, {
      mutationStore: { claim, markCompleted: vi.fn(), markFailed: vi.fn() },
    });
    await replayServer.register(triggerManagementRoutes, { service, enabled: async () => true });
    try {
      const url = "/api/v1/workspaces/default/triggers/" + disabled.triggerId;
      const lookup = await replayServer.inject({
        method: "GET",
        url: url + "/test-receipt",
        headers: { "x-idempotency-key": "test-key" },
      });
      expect(lookup.statusCode).toBe(200);
      expect(lookup.json()).toMatchObject({ deliveryId, test: true });
      const replay = await replayServer.inject({
        method: "POST",
        url: url + "/test",
        headers: { "idempotency-key": "test-key" },
        payload: { revision: created.trigger.revision },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ deliveryId, test: true });
      const unknown = await replayServer.inject({
        method: "GET",
        url: url + "/test-receipt",
        headers: { "x-idempotency-key": "unknown" },
      });
      expect(unknown.statusCode).toBe(404);
    } finally {
      await replayServer.close();
    }
    expect(claim).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
  }, 45_000);
  it("keeps a retained commitment occurrence out of Settings and protects it during config recovery", async () => {
    const { root } = await createRoot([]);
    const storage = createStorage(root);
    const job = spec({ enabled: false });
    storage.cronJobs.createSpec(job);
    const commitment = storage.agentCommitments.upsertByDedupe({
      commitmentId: "config-recovery-commitment",
      sessionId: "config-recovery-session",
      workspaceId: "default",
      kind: "check_in",
      dueAt: "2020-01-01T00:00:00.000Z",
      confidence: 1,
      dedupeKey: "config-recovery-commitment",
      suggestedText: "Check in after the decision.",
    });
    const occurrence = storage.agentCommitments.claimScheduledOccurrence({
      commitmentId: commitment.commitmentId,
      expectedRevision: 1,
    });
    const anchor = storage.cronJobs.get(occurrence.jobId);
    expect(anchor).toMatchObject({ enabled: false, schedule: "0 0 1 1 *", action: "agent_turn" });

    expect(projectStoredCronSpecs(storage.cronJobs.list()).map(({ jobId }) => jobId)).toEqual([job.jobId]);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));
    await owner.reconcileStartupGeneration();
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs).map(({ jobId }) => jobId)).toEqual([job.jobId]);

    const orphan = spec({ jobId: "extraneous-schedule" });
    storage.cronJobs.createSpec(orphan);
    await owner.reconcileCommittedGeneration();
    expect(storage.cronJobs.get(orphan.jobId)).toBeUndefined();
    expect(storage.cronJobs.get(occurrence.jobId)).toEqual(anchor);
    expect(storage.cronRuns.get(occurrence.runId)).toEqual(occurrence);
    expect(storage.agentCommitments.get(commitment.commitmentId)?.scheduledRunId).toBe(occurrence.runId);
  });

  it("records creator proof atomically outside imported config and reviews unchanged historical actions", async () => {
    const job = spec({
      action: "agent_turn",
      actionConfig: {
        agentTurn: {
          prompt: "Read status",
          createdBy: { operatorId: "operator", permissionProfileId: "trusted_local_power" },
        },
      },
    });
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));
    await owner.reconcileStartupGeneration();
    const historical = storage.cronJobs.get(job.jobId)!;
    expect(historical.creatorAuthority).toBeUndefined();
    const reviewed = await owner.updateSpec(job, historical.revision, undefined, {
      actorId: "operator",
      source: "authenticated_operator",
    });
    expect(reviewed.creatorAuthority).toMatchObject({
      actorId: "operator",
      jobId: job.jobId,
      version: "cron.creator-authority.v1",
    });
    expect(JSON.stringify(config.getActivePayload().cronJobs)).not.toContain("creatorAuthority");
    await owner.reconcileCommittedGeneration();
    expect(storage.cronJobs.get(job.jobId)?.creatorAuthority).toEqual(reviewed.creatorAuthority);
    const changed = { ...job, actionConfig: { agentTurn: { ...job.actionConfig!.agentTurn!, prompt: "New action" } } };
    const failing = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage), {
      afterStorageMutation: () => {
        throw new Error("Injected owner rollback");
      },
    });
    await expect(
      failing.updateSpec(changed, reviewed.revision, undefined, {
        actorId: "operator",
        source: "authenticated_operator",
      }),
    ).rejects.toThrow();
    expect(storage.cronJobs.get(job.jobId)?.creatorAuthority).toEqual(reviewed.creatorAuthority);
    expect(storage.cronJobs.get(job.jobId)?.actionConfig).toEqual(job.actionConfig);
  });

  it("serializes config and resource CAS so the stale cron client cannot publish a generation", async () => {
    const job = spec({ name: "Original" });
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    const first = owner.updateSpec({ ...job, name: "First writer" }, 1);
    const stale = owner.updateSpec({ ...job, name: "Stale writer" }, 1);

    await expect(first).resolves.toMatchObject({ name: "First writer", revision: 2 });
    await expect(stale).rejects.toMatchObject({
      name: ConflictError.name,
      code: "WRITE_CONFLICT",
      details: { expectedRevision: 1, currentRevision: 2 },
    });
    expect(config.getRevision()).toBe(2);
    expect(storage.cronJobs.get(job.jobId)).toMatchObject({ name: "First writer", revision: 2 });
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs)).toEqual([
      expect.objectContaining({ jobId: job.jobId, name: "First writer" }),
    ]);
  });

  it("merges a queued settings generation and cron generation without losing either change", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    const settings = config.commit({
      requireExpectedRevision: false,
      previousRuntime: undefined,
      buildCandidate: () => {
        const payload = config.getActivePayload();
        (payload.budgets as { mode: string }).mode = "power";
        return { payload, runtime: undefined };
      },
      apply: () => undefined,
      restore: () => undefined,
    });
    const cron = owner.updateSpec({ ...job, schedule: "15 * * * * America/Los_Angeles" }, 1);

    await expect(Promise.all([settings, cron])).resolves.toBeDefined();
    const active = config.getActivePayload();
    expect(config.getRevision()).toBe(3);
    expect((active.budgets as { mode: string }).mode).toBe("power");
    expect(readCanonicalCronSpecs(active.cronJobs)).toEqual([
      expect.objectContaining({ jobId: job.jobId, schedule: "15 * * * * America/Los_Angeles" }),
    ]);
  });

  it("does not bump config or resource revision for a semantic no-op and still fences stale revisions", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    await expect(owner.updateSpec(job, 1)).resolves.toMatchObject({ revision: 1 });
    expect(config.getRevision()).toBe(1);
    expect(storage.cronJobs.get(job.jobId)?.revision).toBe(1);

    await owner.updateSpec({ ...job, enabled: false }, 1);
    await expect(owner.updateSpec({ ...job, enabled: false }, 1)).rejects.toMatchObject({
      code: "WRITE_CONFLICT",
      details: { expectedRevision: 1, currentRevision: 2 },
    });
    expect(config.getRevision()).toBe(2);
  });

  it("keeps scheduler telemetry out of canonical config and never bumps either revision", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    const beforeConfigRevision = config.getRevision();
    const beforeResourceRevision = storage.cronJobs.get(job.jobId)!.revision;
    storage.cronJobs.mergeRuntimeTelemetry(job.jobId, {
      lastRunAt: "2026-07-13T12:00:00.000Z",
      lastRunId: "run-1",
      lastRunStatus: "ok",
      lastRunOutput: "done",
      nextRunAt: "2026-07-13T13:00:00.000Z",
    });

    expect(config.getRevision()).toBe(beforeConfigRevision);
    expect(storage.cronJobs.get(job.jobId)).toMatchObject({
      revision: beforeResourceRevision,
      lastRunId: "run-1",
      lastRunOutput: "done",
    });
    expect(JSON.stringify(config.getActivePayload().cronJobs)).not.toMatch(/lastRun|nextRun|revision|updatedAt/);
    await expect(owner.updateSpec(job, beforeResourceRevision)).resolves.toMatchObject({ lastRunId: "run-1" });
    expect(config.getRevision()).toBe(beforeConfigRevision);
  });

  it("re-projects nextRunAt when reconcile re-zones a schedule, and keeps it when the schedule is unchanged", async () => {
    const curator = spec({
      jobId: "curator_weekly",
      name: "Curator",
      action: "curator",
      schedule: "0 2 * * 0 America/Los_Angeles",
    });
    const backup = spec({
      jobId: "private_beta_backup_daily",
      name: "Backup",
      action: "backup",
      schedule: "30 2 * * * America/Los_Angeles",
    });
    const improvement = spec({
      jobId: "self_improvement_weekly_replay",
      name: "Improvement",
      action: "improvement",
      schedule: "0 3 * * 0 America/Los_Angeles",
    });
    const { root } = await createRoot([curator, backup, improvement]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(curator);
    storage.cronJobs.createSpec(backup);
    storage.cronJobs.createSpec(improvement);
    const pacificNextRunAt = "2026-07-19T09:00:00.000Z";
    for (const jobId of [curator.jobId, backup.jobId, improvement.jobId]) {
      storage.cronJobs.mergeRuntimeTelemetry(jobId, { lastRunId: "run-1", nextRunAt: pacificNextRunAt });
    }
    const owner = new CronConfigGenerationOwner(new ConfigGenerationService(root), createSqliteAsyncStorage(storage));

    const unchanged = await owner.reconcileSpec({ ...curator, description: "same schedule" });
    expect(unchanged).toMatchObject({ nextRunAt: pacificNextRunAt, lastRunId: "run-1" });

    const rezonedCurator = await owner.reconcileSpec({ ...curator, schedule: "0 2 * * 0 UTC" });
    expect(rezonedCurator.nextRunAt).toBe(computeNextCronRunAt("0 2 * * 0 UTC", new Date()));
    expect(rezonedCurator.nextRunAt).not.toBe(pacificNextRunAt);
    expect(rezonedCurator.lastRunId).toBe("run-1");

    // System maintenance jobs are due-swept by CronAutomation, so they project like curator.
    const rezonedBackup = await owner.reconcileSpec({ ...backup, schedule: "30 2 * * * UTC" });
    expect(rezonedBackup.nextRunAt).toBe(computeNextCronRunAt("30 2 * * * UTC", new Date()));
    expect(rezonedBackup.lastRunId).toBe("run-1");

    // Improvement runs on ImprovementService's own scheduler and projects no nextRunAt.
    const rezonedImprovement = await owner.reconcileSpec({ ...improvement, schedule: "0 3 * * 0 UTC" });
    expect(rezonedImprovement.nextRunAt).toBeUndefined();
    expect(rezonedImprovement.lastRunId).toBe("run-1");
  });

  it("keeps an operator-assigned citadel when a reconciler omits citadelId, and clears it only when named", async () => {
    const scoped = spec({ jobId: "curator_weekly", name: "Curator", action: "curator", citadelId: "team" });
    const { root } = await createRoot([scoped]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(scoped);
    const configGeneration = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(configGeneration, createSqliteAsyncStorage(storage));
    const { citadelId: _omitted, ...withoutScope } = scoped;

    const reconciled = await owner.reconcileSpec({ ...withoutScope, description: "startup ensure" });
    expect(reconciled.citadelId).toBe("team");
    const canonical = (configGeneration.getActivePayload().cronJobs as { jobs: Array<{ citadelId?: string }> }).jobs;
    expect(canonical[0]?.citadelId).toBe("team");

    const cleared = await owner.reconcileSpec({ ...withoutScope, citadelId: undefined });
    expect(cleared.citadelId).toBeUndefined();
  });

  it("rolls Storage back exactly when owner apply fails and publishes the prior canonical state", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    storage.cronJobs.mergeRuntimeTelemetry(job.jobId, {
      lastRunAt: "2026-07-13T12:00:00.000Z",
      lastRunId: "run-before",
      lastRunStatus: "ok",
      lastRunOutput: "exact telemetry",
    });
    const before = storage.cronJobs.get(job.jobId);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage), {
      afterStorageMutation: () => {
        throw new Error("injected cron owner failure");
      },
    });

    await expect(owner.updateSpec({ ...job, name: "Must roll back" }, 1)).rejects.toBeInstanceOf(
      ConfigGenerationApplyError,
    );
    expect(storage.cronJobs.get(job.jobId)).toEqual(before);
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs)).toEqual([job]);
    expect(config.getRevision()).toBe(3);
  });

  it("rolls the staged config back when a resource winner lands after candidate construction", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const config = new ConfigGenerationService(root, undefined, {
      afterCommitMarker: () => {
        storage.cronJobs.updateSpecWithRevision(job.jobId, { name: "Concurrent resource winner" }, 1);
      },
    });
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    await expect(owner.updateSpec({ ...job, name: "Staged loser" }, 1)).rejects.toMatchObject({
      name: ConflictError.name,
      code: "WRITE_CONFLICT",
      details: { expectedRevision: 1, currentRevision: 2 },
    });
    expect(storage.cronJobs.get(job.jobId)).toMatchObject({ name: "Concurrent resource winner", revision: 2 });
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs)).toEqual([job]);
    expect(config.getRevision()).toBe(3);
  });

  it("keeps canonical and Storage committed when only the legacy section mirror fails", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const config = new ConfigGenerationService(root, undefined, {
      beforeMirrorWrite: (filename) => {
        if (filename === "cron-jobs.json") {
          throw new Error("injected mirror failure");
        }
      },
    });
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    await expect(owner.updateSpec({ ...job, name: "Canonical wins" }, 1)).resolves.toMatchObject({
      name: "Canonical wins",
      revision: 2,
    });
    expect(config.isMirrorRepairPending()).toBe(true);
    expect(storage.cronJobs.get(job.jobId)?.name).toBe("Canonical wins");
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs)[0]?.name).toBe("Canonical wins");
    const mirror = JSON.parse(await fs.readFile(path.join(root, "config", "cron-jobs.json"), "utf8"));
    expect(mirror.jobs[0].name).toBe(job.name);
  });

  it("replays a committed hard-crash marker forward, preserving runtime telemetry idempotently", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    storage.cronJobs.mergeRuntimeTelemetry(job.jobId, {
      lastRunAt: "2026-07-13T12:00:00.000Z",
      lastRunId: "run-before-crash",
      lastRunStatus: "ok",
      lastRunOutput: "keep me",
      failureCount: 4,
    });
    const crashingConfig = new ConfigGenerationService(root, undefined, {
      afterCommitMarker: () => {
        throw new Error("simulated hard crash");
      },
    });
    const crashingOwner = new CronConfigGenerationOwner(crashingConfig, createSqliteAsyncStorage(storage));

    await expect(crashingOwner.updateSpec({ ...job, name: "Durable decision" }, 1)).rejects.toThrow(
      "simulated hard crash",
    );
    expect(storage.cronJobs.get(job.jobId)).toMatchObject({ name: job.name, revision: 1 });
    await expect(recoverLastGoodConfigGeneration(root)).resolves.toMatchObject({ recovered: false, revision: 2 });

    const recoveredConfig = new ConfigGenerationService(root);
    const recoveredOwner = new CronConfigGenerationOwner(recoveredConfig, createSqliteAsyncStorage(storage));
    const first = (await recoveredOwner.reconcileCommittedGeneration())[0]!;
    expect(first).toMatchObject({
      name: "Durable decision",
      revision: 2,
      lastRunId: "run-before-crash",
      lastRunOutput: "keep me",
      failureCount: 4,
    });
    const second = (await recoveredOwner.reconcileCommittedGeneration())[0]!;
    expect(second).toEqual(first);
    await recoveredConfig.completeRuntimeOwnerReconciliation();
    expect(recoveredConfig.isRuntimeOwnerReconciliationPending()).toBe(false);
  });

  it("recovers the Gmail watermark, trigger, and job binding together after a committed crash", async () => {
    const job = spec({
      action: "agent_turn",
      actionConfig: {
        agentTurn: {
          workspaceId: "default",
          sessionId: "session",
          prompt: "Review intake",
          createdBy: { operatorId: "operator", permissionProfileId: "trusted_local_power" },
        },
      },
    });
    const { root } = await createRoot([job]);
    const raw = createStorage(root);
    const storage = createSqliteAsyncStorage(raw);
    raw.cronJobs.createSpec(job);
    const triggerId = randomUUID();
    const createdAt = "2026-12-06T12:00:00.000Z";
    const gmail = {
      connectionId: "gmail",
      labelId: "INBOX",
      signInId: "reviewed",
      historyId: "423",
      notBefore: createdAt,
    };
    const record = {
      triggerId,
      workspaceId: "default",
      jobId: job.jobId,
      kind: "gmail" as const,
      enabled: true as const,
      secretRef: null,
      maxPerMinute: 30,
      dailyRunCap: 5,
      createdBy: "operator",
      createdAt,
    };
    const config = new ConfigGenerationService(root, undefined, {
      afterCommitMarker: () => {
        throw new Error("fixture crash");
      },
    });
    const owner = new CronConfigGenerationOwner(config, storage);
    const authority = { actorId: "operator", source: "authenticated_operator" as const };
    const agentTurn = {
      ...job.actionConfig!.agentTurn!,
      eventWake: {
        version: 1 as const,
        eventType: "trigger.mail" as const,
        hookId: triggerId,
        workspaceId: "default",
        sourceSessionId: "session",
        notBefore: createdAt,
        timezone: "UTC",
      },
    };
    await expect(
      owner.updateSpec({ ...job, actionConfig: { agentTurn } }, 1, { nextRunAt: null }, authority, {
        record,
        expectedJobRevision: 1,
        gmail,
      }),
    ).rejects.toThrow("fixture crash");
    expect(owner.isTriggerCreationPending(triggerId)).toBe(true);
    expect(raw.triggers.get(record)).toBeUndefined();
    expect(raw.systemSettings.get(gmailTriggerSettingKey(triggerId))).toBeUndefined();
    expect(raw.cronJobs.get(job.jobId)?.revision).toBe(1);
    await recoverLastGoodConfigGeneration(root);
    const recoveredConfig = new ConfigGenerationService(root);
    const recovered = new CronConfigGenerationOwner(recoveredConfig, storage);
    await recovered.reconcileCommittedGeneration();
    await recovered.reconcileCommittedGeneration();
    expect(raw.triggers.get(record)).toMatchObject({ ...record, revision: 1 });
    expect(raw.systemSettings.get(gmailTriggerSettingKey(triggerId))?.value).toEqual(gmail);
    expect(raw.cronJobs.get(job.jobId)).toMatchObject({
      revision: 2,
      actionConfig: { agentTurn },
      creatorAuthority: { actorId: "operator" },
    });
    await recoveredConfig.completeRuntimeOwnerReconciliation();
    expect(recovered.isTriggerCreationPending(triggerId)).toBe(false);
  });

  it("requires the reviewed Gmail account revision and advances its trigger and cursor together on rebind", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const raw = createStorage(root);
    raw.cronJobs.createSpec(job);
    const scope = { workspaceId: "default", actorId: "operator" };
    const record = raw.triggers.create({
      triggerId: randomUUID(),
      workspaceId: scope.workspaceId,
      jobId: job.jobId,
      kind: "gmail",
      enabled: true,
      secretRef: null,
      maxPerMinute: 30,
      dailyRunCap: 5,
      createdBy: scope.actorId,
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    const connection = raw.integrationConnections.create({
      catalogId: GOOGLE_WORKSPACE_CATALOG_ID,
      key: "google-workspace",
      kind: "productivity",
      label: "Gmail",
      workspaceId: scope.workspaceId,
    });
    const key = gmailTriggerSettingKey(record.triggerId);
    const prior = {
      connectionId: "old-gmail",
      labelId: "INBOX",
      signInId: "old",
      historyId: "100",
      includeFullContent: false,
    };
    raw.systemSettings.set(key, prior);
    const storage = createSqliteAsyncStorage(raw);
    const resolveGmailTriggerAccess = vi.fn(async () => ({
      signInId: "current",
      accessToken: "fixture",
      fullContent: false,
    }));
    const service = createTriggerManagementService(
      {
        storage,
        cronConfigGenerationOwner: new CronConfigGenerationOwner(new ConfigGenerationService(root), storage),
        secretStore: { setSecret: vi.fn(), deleteSecret: vi.fn() },
        googleWorkspaceOAuth: {
          resolveGmailTriggerAccess,
          getGmailTriggerReview: vi.fn(async () => ({ accountLabel: "Reviewed account" })),
        },
      },
      vi.fn(),
    );
    let labelExists = false;
    let advanceCursor = false;
    const fakeProfile = vi.fn(async (request: URL) => {
      if (request.pathname.includes("/labels/")) {
        return labelExists ? Response.json({ id: "INBOX" }) : new Response(null, { status: 404 });
      }
      if (advanceCursor) raw.systemSettings.set(key, { ...prior, historyId: "101" });
      return Response.json({ historyId: "200" });
    });
    vi.stubGlobal("fetch", fakeProfile);
    const input = {
      revision: record.revision,
      connectionId: connection.connectionId,
      expectedConnectionRevision: connection.revision,
    };
    await expect(
      service.rebindGmail(scope, record.triggerId, { ...input, expectedConnectionRevision: "stale" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(fakeProfile).not.toHaveBeenCalled();
    await expect(service.rebindGmail(scope, record.triggerId, input)).rejects.toMatchObject({ status: 422 });
    expect(raw.triggers.get(record)?.revision).toBe(record.revision);
    labelExists = true;
    advanceCursor = true;
    await expect(service.rebindGmail(scope, record.triggerId, input)).rejects.toMatchObject({ status: 409 });
    advanceCursor = false;
    expect(raw.triggers.get(record)?.revision).toBe(record.revision);
    expect(raw.systemSettings.get(key)?.value).toMatchObject({ ...prior, historyId: "101" });
    await expect(service.rebindGmail(scope, record.triggerId, input)).resolves.toMatchObject({
      revision: record.revision + 1,
      gmail: { labelId: "INBOX", includeFullContent: false },
    });
    expect(resolveGmailTriggerAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedConnectionRevision: connection.revision }),
    );
    expect(raw.systemSettings.get(key)?.value).toMatchObject({
      connectionId: connection.connectionId,
      signInId: "current",
      historyId: "200",
      notBefore: expect.any(String),
    });
  });

  it("replays a committed hard-crash delete by removing the now-extraneous Storage spec", async () => {
    const job = spec();
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    storage.cronJobs.mergeRuntimeTelemetry(job.jobId, {
      lastRunId: "telemetry-on-deleted-job",
      lastRunStatus: "ok",
    });
    const crashingConfig = new ConfigGenerationService(root, undefined, {
      afterCommitMarker: () => {
        throw new Error("simulated delete crash");
      },
    });
    const crashingOwner = new CronConfigGenerationOwner(crashingConfig, createSqliteAsyncStorage(storage));

    await expect(crashingOwner.deleteSpec(job.jobId, 1)).rejects.toThrow("simulated delete crash");
    expect(storage.cronJobs.get(job.jobId)).toBeDefined();
    await recoverLastGoodConfigGeneration(root);

    const recoveredConfig = new ConfigGenerationService(root);
    const recoveredOwner = new CronConfigGenerationOwner(recoveredConfig, createSqliteAsyncStorage(storage));
    expect(await recoveredOwner.reconcileCommittedGeneration()).toEqual([]);
    expect(storage.cronJobs.get(job.jobId)).toBeUndefined();
    expect(await recoveredOwner.reconcileCommittedGeneration()).toEqual([]);
    await recoveredConfig.completeRuntimeOwnerReconciliation();
  });

  // Fixed-minute schedules match a five-minute due window (02:45-02:49 for "45 2"), and the scheduler fires a
  // job that has not run in an open window on its next tick, so an in-window projection is intended.
  it.each([
    { now: "2026-10-17T02:44:30.000Z", expected: "2026-10-17T02:45:00.000Z" },
    { now: "2026-10-17T02:45:00.000Z", expected: "2026-10-17T02:46:00.000Z" },
    { now: "2026-10-17T02:47:10.000Z", expected: "2026-10-17T02:48:00.000Z" },
    { now: "2026-10-17T02:50:30.000Z", expected: "2026-10-18T02:45:00.000Z" },
  ])(
    "projects nextRunAt $expected at $now for a due-swept system job when a committed generation changes its spec",
    async ({ now, expected }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(now));
      const stored = spec({
        jobId: PRIVATE_BETA_BACKUP_JOB_ID,
        name: "Private Beta Daily Backup",
        action: "backup",
        schedule: "30 2 * * * UTC",
      });
      const committed = { ...stored, schedule: "45 2 * * * UTC" };
      const { root } = await createRoot([committed]);
      const storage = createStorage(root);
      storage.cronJobs.createSpec(stored);
      const owner = new CronConfigGenerationOwner(new ConfigGenerationService(root), createSqliteAsyncStorage(storage));

      const [reconciled] = await owner.reconcileCommittedGeneration();

      expect(reconciled).toMatchObject({ jobId: PRIVATE_BETA_BACKUP_JOB_ID, schedule: committed.schedule });
      expect(reconciled?.nextRunAt).toBe(expected);
    },
  );

  it("canonicalizes legacy telemetry and adopts Storage-only specs once without disturbing telemetry", async () => {
    const canonicalJob = spec();
    const legacyJob = { ...canonicalJob, lastRunAt: "2026-07-13T10:00:00.000Z", revision: 99 };
    const storageOnly = spec({ jobId: "storage-only", name: "Storage only" });
    const { root } = await createRoot([legacyJob]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(canonicalJob);
    storage.cronJobs.mergeRuntimeTelemetry(canonicalJob.jobId, {
      lastRunId: "canonical-telemetry",
      lastRunStatus: "ok",
    });
    storage.cronJobs.createSpec(storageOnly);
    storage.cronJobs.mergeRuntimeTelemetry(storageOnly.jobId, {
      lastRunId: "storage-telemetry",
      lastRunStatus: "ok",
    });
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    await owner.reconcileStartupGeneration();
    expect(config.getRevision()).toBe(2);
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs).map((item) => item.jobId)).toEqual([
      canonicalJob.jobId,
      storageOnly.jobId,
    ]);
    expect(JSON.stringify(config.getActivePayload().cronJobs)).not.toMatch(/lastRunAt|revision|updatedAt/);
    expect(storage.cronJobs.get(canonicalJob.jobId)).toMatchObject({
      revision: 1,
      lastRunId: "canonical-telemetry",
    });
    expect(storage.cronJobs.get(storageOnly.jobId)).toMatchObject({ revision: 1, lastRunId: "storage-telemetry" });

    const before = storage.cronJobs.list();
    await owner.reconcileStartupGeneration();
    expect(config.getRevision()).toBe(2);
    expect(storage.cronJobs.list()).toEqual(before);
  });

  it("preserves a disabled commitment run anchor across config projection and recovery", async () => {
    const job = spec();
    const anchor = spec({
      jobId: `commitment_${"a".repeat(40)}`,
      name: "Commitment occurrence",
      action: "agent_turn",
      actionConfig: {
        agentTurn: {
          prompt: "Check the reminder",
          commitment: { commitmentId: "reminder", revision: 1, materialSha256: "b".repeat(64) },
        },
      },
      schedule: "0 0 1 1 *",
      enabled: false,
    });
    const { root } = await createRoot([job]);
    const storage = createStorage(root);
    storage.cronJobs.createSpec(job);
    const storedAnchor = storage.cronJobs.createSpec(anchor);
    const config = new ConfigGenerationService(root);
    const owner = new CronConfigGenerationOwner(config, createSqliteAsyncStorage(storage));

    expect(projectStoredCronSpecs(storage.cronJobs.list())).toEqual([job]);
    await owner.reconcileStartupGeneration();
    expect(readCanonicalCronSpecs(config.getActivePayload().cronJobs)).toEqual([job]);
    await owner.reconcileCommittedGeneration();
    expect(storage.cronJobs.get(anchor.jobId)).toEqual(storedAnchor);
  });
});

function spec(overrides: Partial<CronJobSpecInput> = {}): CronJobSpecInput {
  return {
    jobId: "operator-hourly",
    name: "Operator hourly",
    action: "task",
    schedule: "0 * * * * America/Los_Angeles",
    enabled: true,
    ...overrides,
  };
}

async function createRoot(jobs: unknown[]): Promise<{ root: string; payload: CompleteUnifiedConfigPayload }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-cron-generation-"));
  roots.push(root);
  const payload = JSON.parse(
    await fs.readFile(path.resolve(process.cwd(), "../../config/goatcitadel.example.json"), "utf8"),
  ) as CompleteUnifiedConfigPayload;
  payload.cronJobs = { jobs };
  const configDir = path.join(root, "config");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "goatcitadel.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  for (const [section, filename] of [
    ["assistant", "assistant.config.json"],
    ["toolPolicy", "tool-policy.json"],
    ["budgets", "budgets.json"],
    ["llm", "llm-providers.json"],
    ["cronJobs", "cron-jobs.json"],
  ] as const) {
    await fs.writeFile(path.join(configDir, filename), `${JSON.stringify(payload[section], null, 2)}\n`, "utf8");
  }
  return { root, payload };
}

function createStorage(root: string): Storage {
  const storage = new Storage({
    dbPath: path.join(root, "state", "gateway.sqlite"),
    transcriptsDir: path.join(root, "state", "transcripts"),
    auditDir: path.join(root, "state", "audit"),
  });
  stores.push(storage);
  return storage;
}
