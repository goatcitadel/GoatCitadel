import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildCronCreatorAuthority, hasCurrentCronCreatorAuthority } from "@goatcitadel/contracts";
import { CronJobRepository } from "./cron-job-repo.js";
import { StateValidationQuarantineRepository } from "./state-validation-quarantine-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createRepo(): CronJobRepository {
  const dbPath = tempDbs.path("goatcitadel-cron-job-repo");
  const db = tempDbs.open({ dbPath });
  return new CronJobRepository(db);
}

describe("CronJobRepository", () => {
  it("bounds the event-job scan before mapping unrelated schedules and supports a stable job cursor", () => {
    const repo = createRepo();
    for (const jobId of ["event-a", "event-b"]) {
      repo.upsert({
        jobId,
        name: jobId,
        action: "agent_turn",
        enabled: true,
        schedule: "* * * * * UTC",
        actionConfig: {
          agentTurn: {
            prompt: "Check",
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
    }
    for (let i = 0; i < 30; i++)
      repo.upsert({
        jobId: `ordinary-${i}`,
        name: "Ordinary",
        action: "task",
        schedule: "* * * * * UTC",
        enabled: true,
      });
    assert.deepEqual(
      repo.listEventJobs({ limit: 1 }).map((job) => job.jobId),
      ["event-a"],
    );
    assert.deepEqual(
      repo.listEventJobs({ afterJobId: "event-a", limit: 20 }).map((job) => job.jobId),
      ["event-b"],
    );
  });
  it("never imports creator proof, binds only an exact server actor, preserves harmless edits and invalidates changed actions", () => {
    const repo = createRepo();
    const spec = {
      jobId: "creator-proof",
      name: "Creator proof",
      action: "agent_turn" as const,
      schedule: "0 12 * * * UTC",
      enabled: true,
      actionConfig: {
        agentTurn: {
          prompt: "Read current status",
          createdBy: { operatorId: "operator", authActorId: "operator", permissionProfileId: "trusted_local_power" },
        },
      },
    };
    const forged = buildCronCreatorAuthority(spec, { actorId: "operator", source: "authenticated_operator" });
    const imported = repo.reconcileSpec({ ...spec, creatorAuthority: forged } as typeof spec);
    assert.equal(imported.creatorAuthority, undefined);
    assert.throws(
      () =>
        repo.bindCreatorAuthority(spec.jobId, imported.revision, {
          actorId: "foreign",
          source: "authenticated_operator",
        }),
      /canonical actor/u,
    );
    assert.throws(
      () =>
        repo.bindCreatorAuthority(spec.jobId, imported.revision + 1, {
          actorId: "operator",
          source: "authenticated_operator",
        }),
      /changed since/u,
    );
    const bound = repo.bindCreatorAuthority(spec.jobId, imported.revision, {
      actorId: "operator",
      source: "authenticated_operator",
    });
    assert.equal(hasCurrentCronCreatorAuthority(bound), true);
    assert.deepEqual(bound.creatorAuthority, forged);
    const renamed = repo.updateSpecWithRevision(spec.jobId, { name: "Reviewed schedule" }, bound.revision);
    assert.deepEqual(renamed.creatorAuthority, forged);
    const changed = repo.reconcileSpec({
      ...spec,
      actionConfig: { agentTurn: { ...spec.actionConfig.agentTurn, prompt: "Changed objective" } },
    });
    assert.equal(changed.creatorAuthority, undefined);
    const reviewed = repo.bindCreatorAuthority(spec.jobId, changed.revision, {
      actorId: "operator",
      source: "authenticated_operator",
    });
    assert.equal(hasCurrentCronCreatorAuthority(reviewed), true);
    assert.notEqual(reviewed.creatorAuthority?.actionSha256, forged.actionSha256);
    assert.equal(
      repo.reconcileSpec({ ...spec, jobId: "copied-job", creatorAuthority: forged } as typeof spec).creatorAuthority,
      undefined,
    );
  });

  it("reuses the existing row when a cron job is unchanged", () => {
    const repo = createRepo();
    const job = {
      jobId: "cost-report-hourly",
      name: "Cost Report Hourly",
      action: "cost_report" as const,
      description: undefined,
      schedule: "0 * * * * America/Los_Angeles",
      enabled: true,
      endAt: undefined,
      lastRunAt: "2026-03-29T10:00:00.000Z",
      nextRunAt: "2026-03-29T11:00:00.000Z",
    };

    const first = repo.upsert(job, "2026-03-29T10:30:00.000Z");
    const second = repo.upsertIfChanged(job, "2026-03-29T10:31:00.000Z");

    assert.equal(second.updatedAt, first.updatedAt);
    assert.deepEqual(repo.list(), [first]);
  });

  it("updates changed jobs, maps optional fields, deletes rows, and guards malformed adapter output", () => {
    const repo = createRepo();
    const job = {
      jobId: "daily-summary",
      name: "Daily Summary",
      action: "watchdog" as const,
      actionConfig: { watchdog: { checkId: "runtime_health" as const, notifyHomeChannel: true } },
      description: "Send a summary",
      schedule: "0 8 * * * America/Los_Angeles",
      enabled: false,
      endAt: "2026-04-01T00:00:00.000Z",
      lastRunAt: undefined,
      nextRunAt: "2026-03-30T08:00:00.000Z",
    };

    const first = repo.upsert(job, "2026-03-29T10:30:00.000Z");
    const changed = repo.upsertIfChanged(
      {
        ...job,
        enabled: true,
        lastRunAt: "2026-03-30T08:00:00.000Z",
      },
      "2026-03-30T08:01:00.000Z",
    );

    assert.equal(changed.enabled, true);
    assert.equal(changed.updatedAt, "2026-03-30T08:01:00.000Z");
    assert.deepEqual(repo.get(job.jobId)?.actionConfig, {
      watchdog: { checkId: "runtime_health", notifyHomeChannel: true },
    });
    assert.equal(repo.delete(job.jobId), true);
    assert.equal(repo.delete(job.jobId), false);
    assert.equal(repo.get(job.jobId), undefined);

    const internal = repo as unknown as {
      getStmt: { get: (...args: unknown[]) => unknown };
      listStmt: { all: (...args: unknown[]) => unknown[] };
    };
    internal.getStmt = { get: () => ({ job_id: "bad" }) };
    assert.throws(() => repo.get("bad-job"), /cron_jobs query returned an unexpected row shape/);

    internal.listStmt = { all: () => [null] };
    assert.throws(() => repo.list(), /cron_jobs query returned an unexpected row shape/);

    assert.equal(first.updatedAt, "2026-03-29T10:30:00.000Z");
  });
});

describe("CronJobRepository row-shape diagnostics", () => {
  it("names the offending columns when a row fails shape validation", () => {
    const repo = createRepo();
    const validRow = {
      job_id: "j",
      name: "n",
      action: "task",
      action_config_json: null,
      description: null,
      schedule: "s",
      enabled: 1,
      end_at: null,
      last_run_at: null,
      next_run_at: null,
      workdir: null,
      context_from: null,
      last_run_output: null,
      last_run_id: null,
      last_run_status: null,
      last_run_evidence_envelope_id: null,
      last_failure_at: null,
      last_failure_json: null,
      failure_count: null,
      backoff_until: null,
      updated_at: "u",
    };
    // Mirror the real failure mode: a column missing from the table entirely
    // (undefined) plus a wrong-typed column.
    const { last_run_status: _dropped, ...missingColumn } = validRow;
    const internal = repo as unknown as { getStmt: { get: (...args: unknown[]) => unknown } };
    internal.getStmt = { get: () => ({ ...missingColumn, enabled: "1" }) };

    assert.throws(
      () => repo.get("j"),
      (error: unknown) =>
        error instanceof TypeError &&
        /cron_jobs query returned an unexpected row shape/.test(error.message) &&
        /last_run_status: expected string \| null, got undefined/.test(error.message) &&
        /enabled: expected number, got string/.test(error.message),
    );
  });
});

describe("CronJobRepository sanitization", () => {
  it("quarantines a cron job whose action_config_json is malformed and falls back to undefined", () => {
    const dbPath = tempDbs.path("gc-cron-sanitize");
    const db = tempDbs.open({ dbPath });
    const quarantine = new StateValidationQuarantineRepository(db);
    const repo = new CronJobRepository(db, { quarantine });

    const cron = repo.upsert({
      jobId: `sanitize-test-${randomUUID()}`,
      name: "Sanitize Test",
      action: "watchdog" as const,
      actionConfig: { watchdog: { checkId: "runtime_health" as const, notifyHomeChannel: false } },
      description: undefined,
      schedule: "0 * * * * America/Los_Angeles",
      enabled: true,
      endAt: undefined,
      lastRunAt: undefined,
      nextRunAt: undefined,
    });

    db.prepare("UPDATE cron_jobs SET action_config_json = ? WHERE job_id = ?").run("{not json", cron.jobId);

    const reloaded = repo.get(cron.jobId);
    assert.ok(reloaded);
    assert.equal(reloaded.actionConfig, undefined);
    assert.equal(quarantine.count(), 1);
    const entry0 = quarantine.list(10)[0];
    assert.ok(entry0);
    assert.equal(entry0.store, "cron_job.action_config");
    assert.equal(entry0.rowId, cron.jobId);
    assert.match(entry0.schemaError, /json_parse|schema/);
  });
});

describe("CronJobRepository workdir/contextFrom/lastRunOutput/lastRunId", () => {
  it("saves a guarded next run only while the job is unedited, and the rest of the result either way", () => {
    const repo = createRepo();
    const next = "2026-12-12T10:30:00.000Z";
    const { revision } = repo.createSpec({
      jobId: "guarded",
      name: "Guarded",
      action: "task",
      schedule: "30 10 * * * UTC",
      enabled: true,
    });
    const unedited = repo.mergeRuntimeTelemetry("guarded", { nextRunAt: next, nextRunAtRevision: revision });
    assert.equal(unedited.nextRunAt, next);

    const edited = "2026-12-11T11:30:00.000Z";
    repo.updateSpecWithRevision("guarded", { schedule: "30 11 * * * UTC" }, revision);
    repo.mergeRuntimeTelemetry("guarded", { nextRunAt: edited });
    const late = repo.mergeRuntimeTelemetry("guarded", {
      lastRunId: "run-1",
      lastRunStatus: "ok",
      nextRunAt: next,
      nextRunAtRevision: revision,
    });
    assert.equal(late.nextRunAt, edited);
    assert.equal(late.lastRunId, "run-1");
    assert.equal(late.lastRunStatus, "ok");
  });

  it("persists and reads new columns", () => {
    const repo = createRepo();
    const saved = repo.upsert({
      jobId: "probe",
      name: "Probe",
      action: "no_agent" as const,
      actionConfig: { noAgent: { command: "echo", args: ["alert"] } },
      schedule: "*/5 * * * *",
      enabled: true,
      workdir: "/tmp/test",
      contextFrom: "upstream",
      lastRunOutput: "alert",
      lastRunId: "run-1",
      lastRunStatus: "failed",
      lastRunEvidenceEnvelopeId: "env-cron-1",
      lastFailureAt: "2026-07-05T12:00:00.000Z",
      lastFailure: { message: "downstream refused", code: "ProviderError" },
      failureCount: 2,
      backoffUntil: "2026-07-05T12:02:00.000Z",
    });
    const reloaded = repo.get("probe");
    assert.equal(reloaded?.workdir, "/tmp/test");
    assert.equal(reloaded?.contextFrom, "upstream");
    assert.equal(reloaded?.lastRunOutput, "alert");
    assert.equal(reloaded?.lastRunId, "run-1");
    assert.equal(reloaded?.lastRunStatus, "failed");
    assert.equal(reloaded?.lastRunEvidenceEnvelopeId, "env-cron-1");
    assert.equal(reloaded?.lastFailureAt, "2026-07-05T12:00:00.000Z");
    assert.deepEqual(reloaded?.lastFailure, { message: "downstream refused", code: "ProviderError" });
    assert.equal(reloaded?.failureCount, 2);
    assert.equal(reloaded?.backoffUntil, "2026-07-05T12:02:00.000Z");
    assert.equal(reloaded?.action, "no_agent");
    assert.equal(saved.workdir, "/tmp/test");
    assert.equal(saved.lastRunEvidenceEnvelopeId, "env-cron-1");
  });
});
