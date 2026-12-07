import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createSqliteAsyncStorage } from "./async-storage.js";
import { CronRunRepository } from "./cron-run-repo.js";
import { Storage } from "./index.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";
import type { RecordTriggerDeliveryResult } from "./trigger-repo.js";
import { delivery, trigger } from "./trigger-test-fixtures.js";

function storageFixture(t: TestContext) {
  const files = new TempSqliteFiles();
  t.after(() => files.cleanup());
  const dbPath = files.path("gc-trigger-repo");
  const root = path.dirname(dbPath);
  const openSync = () =>
    files.track(
      new Storage({
        dbPath,
        transcriptsDir: root,
        auditDir: root,
      }),
    );
  return { dbPath, root, openSync, open: () => createSqliteAsyncStorage(openSync()) };
}

test("SQLite trigger settings round-trip and updates are revision and workspace fenced", async (t) => {
  const db = storageFixture(t).open();
  const a = await db.triggers.create(trigger);
  const gmail = { ...trigger, triggerId: "gmail", kind: "gmail" as const, secretRef: null, includeFields: undefined };
  const b = await db.triggers.create(gmail);
  await db.triggers.create({ ...gmail, triggerId: "other", workspaceId: "workspace-b" });
  assert.deepEqual(a, { ...trigger, revision: 1 });
  assert.deepEqual(b, {
    triggerId: "gmail",
    workspaceId: trigger.workspaceId,
    kind: "gmail",
    enabled: true,
    secretRef: null,
    jobId: trigger.jobId,
    maxPerMinute: 5,
    dailyRunCap: 20,
    revision: 1,
    createdBy: trigger.createdBy,
    createdAt: trigger.createdAt,
  });
  assert.deepEqual(await db.triggers.list("workspace-a"), [b, a]);
  assert.equal(await db.triggers.get({ ...trigger, workspaceId: "workspace-b" }), undefined);
  const update = { ...trigger, enabled: false, dailyRunCap: 7, includeFields: ["subject"] };
  assert.equal(await db.triggers.update({ ...trigger, workspaceId: "workspace-b" }, 1, update), undefined);
  assert.deepEqual(await db.triggers.update(trigger, 1, update), { ...update, revision: 2 });
  assert.equal(await db.triggers.update(trigger, 1, trigger), undefined);
  await assert.rejects(db.triggers.create({ ...trigger, triggerId: "invalid", secretRef: "raw-secret" }), /keychain/);
  await assert.rejects(db.triggers.create({ ...gmail, triggerId: "invalid", maxPerMinute: 0 }), /maxPerMinute/);
  await db.close();
});

test("SQLite trigger and delivery lists are bounded and fenced by workspace and actor", async (t) => {
  const db = storageFixture(t).open();
  const scope = { workspaceId: trigger.workspaceId, actorId: trigger.createdBy };
  const owned = await db.triggers.create(trigger);
  const another = await db.triggers.create({ ...trigger, triggerId: "trigger-b" });
  const foreign = await db.triggers.create({ ...trigger, triggerId: "foreign", createdBy: "another-operator" });
  const otherWorkspace = await db.triggers.create({ ...trigger, triggerId: "workspace", workspaceId: "foreign" });
  for (const record of [owned, another, foreign, otherWorkspace]) {
    await db.triggers.recordDelivery({
      ...delivery,
      triggerId: record.triggerId,
      workspaceId: record.workspaceId,
      deliveryId: record.triggerId,
    });
  }
  assert.deepEqual(await db.triggers.listByActor(scope, 1), [owned]);
  assert.deepEqual(await db.triggers.listByActor(scope, 10), [owned, another]);
  assert.deepEqual(
    (await db.triggers.listLatestDeliveriesByActor(scope, 1)).map(({ deliveryId }) => deliveryId),
    [another.triggerId],
  );
  assert.deepEqual(
    (await db.triggers.listLatestDeliveriesByActor(scope, 10)).map(({ deliveryId }) => deliveryId),
    [another.triggerId, owned.triggerId],
  );

  const createJob = async (jobId: string, workspaceId: string, actorId: string, enabled = true, name = jobId) => {
    const job = await db.cronJobs.upsert({
      jobId,
      name,
      action: "agent_turn",
      schedule: "* * * * * UTC",
      enabled,
      actionConfig: {
        agentTurn: {
          workspaceId,
          sessionId: "fixture-session",
          prompt: "Review the fixture",
          inertInboxFallback: false,
          createdBy: { operatorId: actorId, permissionProfileId: "fixture-profile" },
        },
      },
    });
    return db.cronJobs.bindCreatorAuthority(job.jobId, job.revision, { actorId, source: "authenticated_operator" });
  };
  await createJob("00-foreign-workspace", "foreign", scope.actorId, true, "Private job name");
  await createJob("01-foreign-actor", scope.workspaceId, "another-operator");
  await createJob("02-disabled", scope.workspaceId, scope.actorId, false);
  const candidate = await createJob("03-candidate", scope.workspaceId, scope.actorId);
  const later = await createJob("04-candidate", scope.workspaceId, scope.actorId, true, "Monthly 50%_! review");
  assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1), [candidate]);
  assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1, " 04-CANDIDATE "), [later]);
  assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1, " MONTHLY 50%_! "), [later]);
  assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1, "private job name"), []);
  assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1, "01-foreign-actor"), []);

  const linked = await db.triggers.create({ ...trigger, triggerId: "trigger-last", jobId: later.jobId });
  await db.triggers.create({ ...trigger, triggerId: "trigger-foreign-job", jobId: "00-foreign-workspace" });
  assert.deepEqual(await db.triggers.listByActor(scope, 1, " GGER-B "), [another]);
  assert.deepEqual(await db.triggers.listByActor(scope, 1, "MONTHLY 50%_!"), [linked]);
  assert.deepEqual(await db.triggers.listByActor(scope, 1, "private job name"), []);
  for (const wildcard of ["%", "_", "!"]) {
    assert.deepEqual(await db.triggers.listByActor(scope, 1, wildcard), [linked]);
    assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1, wildcard), [later]);
  }
  assert.deepEqual(await db.triggers.listByActor(scope, 1, "x' OR 1=1 --"), []);
  assert.deepEqual(await db.cronJobs.listTriggerCandidates(scope, 1, "x' OR 1=1 --"), []);
  await db.close();
});

test("SQLite admits against the UTC day at debit and commits cap denial before a retry", (t) => {
  const storage = storageFixture(t).openSync();
  const source = storage.triggers.create({ ...trigger, dailyRunCap: 1 });
  const job = storage.cronJobs.upsert({
    jobId: source.jobId,
    name: "Fixture",
    schedule: "* * * * * UTC",
    action: "agent_turn",
    enabled: true,
    actionConfig: {
      agentTurn: {
        prompt: "Review the fixture",
        workspaceId: source.workspaceId,
        sessionId: "fixture-session",
        eventWake: {
          version: 1,
          eventType: "trigger.webhook",
          hookId: source.triggerId,
          workspaceId: source.workspaceId,
          sourceSessionId: "fixture-session",
          timezone: "UTC",
          notBefore: source.createdAt,
        },
      },
    },
  });
  const payloadHash = "a".repeat(64);
  const enqueue = (id: string) => {
    storage.triggers.recordDelivery({
      ...delivery,
      eventId: id,
      deliveryId: id,
      evidenceArtifactId: id,
      outcome: "accepted",
      reason: "dispatch_pending",
    });
    storage.evidenceEnvelopes.create({
      envelopeId: id,
      eventKind: "trigger_delivery",
      workspaceId: source.workspaceId,
      contentHash: payloadHash,
      payloadHash,
      signatureStatus: "unsigned_local",
      metadata: {
        trustLevel: "untrusted_external",
        triggerId: source.triggerId,
        triggerRevision: source.revision,
        jobId: job.jobId,
        jobRevision: job.revision,
      },
    });
    return {
      jobId: job.jobId,
      expectedJobRevision: job.revision,
      admissionKey: "event:" + id,
      scheduledFor: source.createdAt,
      eventSource: {
        eventId: id,
        eventType: "trigger.webhook" as const,
        workspaceId: source.workspaceId,
        sourceConnectionId: source.triggerId,
        payloadHash,
        evidenceArtifactId: id,
        triggerRevision: source.revision,
      },
    };
  };
  const prepare = storage.db.prepare.bind(storage.db);
  let clock = "2026-12-06T23:59:59.999Z";
  t.mock.method(storage.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    if (sql.includes("AS now_iso")) {
      return { ...statement, get: <T>() => ({ now_iso: clock }) as T };
    }
    if (sql.includes("FROM trigger_deliveries") && sql.includes("delivery_id = ? AND outcome = 'accepted'")) {
      clock = "2026-12-07T00:00:00.001Z";
    }
    return statement;
  });
  const runs = new CronRunRepository(storage.db);
  const first = runs.beginAdmission(enqueue("admitted"));
  assert.equal(first.outcome, "begun");
  assert.ok(first.outcome === "begun");
  assert.equal(first.run.createdAt, clock);
  assert.equal(storage.systemSettings.get("trigger:daily-runs:trigger-a:2026-12-06"), undefined);
  assert.equal(storage.systemSettings.get("trigger:daily-runs:trigger-a:2026-12-07")?.value, 1);
  runs.terminalize(first.run, { status: "failed", failure: { message: "fixture" } });
  const denied = enqueue("denied");
  assert.throws(() => runs.beginAdmission(denied), /daily run cap/);
  assert.equal(storage.triggers.getDelivery(source, "denied")?.reason, "daily_run_cap");
  assert.equal(runs.getByAdmission(job.jobId, denied.admissionKey), undefined);
  const next = "2026-12-08T00:00:00.000Z";
  assert.throws(() => runs.beginAdmission(denied, next), /no longer owns/);
  assert.equal(runs.beginAdmission(enqueue("next-day"), next).outcome, "begun");
  assert.equal(storage.systemSettings.get("trigger:daily-runs:trigger-a:2026-12-08")?.value, 1);
});

test("SQLite deduplicates across reopen without changing or leaking the first receipt", async (t) => {
  const fixture = storageFixture(t);
  let db = fixture.open();
  await db.triggers.create(trigger);
  const other = { ...trigger, triggerId: "trigger-b", workspaceId: "workspace-b" };
  await db.triggers.create(other);
  assert.deepEqual(await db.triggers.recordDelivery({ ...delivery, workspaceId: other.workspaceId }), {
    outcome: "not_found",
  });
  const { workspaceId: _scope, ...receipt } = delivery;
  assert.deepEqual(await db.triggers.recordDelivery(delivery), { outcome: "inserted", delivery: receipt });
  await db.close();
  db = fixture.open();
  assert.deepEqual(
    await db.triggers.recordDelivery({
      ...delivery,
      deliveryId: "replay",
      receivedAt: "2026-12-06T19:01:00.000Z",
      outcome: "accepted",
      reason: "different",
    }),
    { outcome: "duplicate", delivery: receipt },
  );
  assert.deepEqual(await db.triggers.listRecentDeliveries(trigger, 5), [receipt]);
  assert.deepEqual(await db.triggers.listRecentDeliveries({ ...trigger, workspaceId: other.workspaceId }, 5), []);
  assert.deepEqual(await db.triggers.recordDelivery({ ...delivery, triggerId: "absent" }), { outcome: "not_found" });
  await assert.rejects(db.triggers.recordDelivery({ ...delivery, eventId: "different" }), /unique/i);
  await assert.rejects(db.triggers.recordDelivery({ ...delivery, eventId: " " }), /eventId/);
  await assert.rejects(db.triggers.recordDelivery({ ...delivery, receivedAt: "yesterday" }), /receivedAt/);
  const second = { ...delivery, deliveryId: "delivery-b", eventId: "EVENT-17" };
  assert.equal((await db.triggers.recordDelivery(second)).outcome, "inserted");
  assert.equal(
    (await db.triggers.recordDelivery({ ...delivery, ...other, deliveryId: "delivery-c" })).outcome,
    "inserted",
  );
  assert.deepEqual(
    (await db.triggers.listRecentDeliveries(trigger, 0)).map((row) => row.deliveryId),
    ["delivery-b"],
  );
  assert.deepEqual(
    (await db.triggers.listRecentDeliveries(trigger, 1000)).map((row) => row.deliveryId),
    ["delivery-b", "delivery-a"],
  );
  await db.close();
});

test("two independent SQLite writers return the same canonical delivery", { timeout: 60_000 }, async (t) => {
  const children: ReturnType<typeof spawn>[] = [];
  const exits: Promise<unknown[]>[] = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(exits);
  });
  const { dbPath, root, open } = storageFixture(t);
  const db = open();
  await db.triggers.create(trigger);
  const extension = path.extname(fileURLToPath(import.meta.url));
  const entry = fileURLToPath(new URL("./trigger-sqlite.test-worker" + extension, import.meta.url));
  const loader = extension === ".ts" ? ["--import", "tsx"] : [];
  for (const id of ["race-a", "race-b"]) {
    const child = spawn(process.execPath, [...loader, entry, dbPath, root, id], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
    });
    children.push(child);
    exits.push(once(child, "exit"));
  }
  const untilMessage = (index: number) =>
    Promise.race([
      once(children[index]!, "message").then(([message]) => message),
      exits[index]!.then(([code, signal]) => {
        throw new Error(`Trigger writer exited: ${code ?? signal}`);
      }),
    ]);
  assert.deepEqual(await Promise.all(children.map((_child, index) => untilMessage(index))), ["ready", "ready"]);
  const replies = children.map((_child, index) => untilMessage(index));
  for (const child of children) child.send("go");
  const messages: Array<{ result?: RecordTriggerDeliveryResult; error?: string }> = await Promise.all(replies);
  const results = messages.map(({ result, error }) => {
    assert.ok(result, error);
    assert.ok(result.outcome !== "not_found");
    return result;
  });
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ["duplicate", "inserted"]);
  assert.deepEqual(results[0]?.delivery, results[1]?.delivery);
  assert.deepEqual(await db.triggers.listRecentDeliveries(trigger, 5), [results[0]?.delivery]);
  assert.deepEqual(await Promise.all(exits), [
    [0, null],
    [0, null],
  ]);
  await db.close();
});
