import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { createPostgresRemoteStorage } from "./postgres/remote-storage.js";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";
import { delivery, trigger } from "./trigger-test-fixtures.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

test(
  "two PostgreSQL storage workers return the same canonical delivery and keep it workspace-scoped",
  { skip: !connectionString, timeout: 120_000 },
  async () => {
    assert.ok(connectionString);
    const scope = await createRemoteWorkerPostgresTestScope(connectionString, "trigger_repo");
    const files = new TempSqliteFiles();
    const workers: ReturnType<typeof createPostgresRemoteStorage>[] = [];
    try {
      const url = new URL(connectionString);
      url.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
      for (const id of ["a", "b"]) {
        const dir = path.dirname(files.path(`gc-trigger-pg-${id}`));
        workers.push(
          createPostgresRemoteStorage({
            connection: { connectionString: url.toString(), database: url.pathname.slice(1) },
            migrationsTable: "schema_migrations",
            transcriptsDir: dir,
            auditDir: dir,
            startupWaitTimeoutMs: 60_000,
          }),
        );
      }
      await Promise.all(workers.map((worker) => worker.waitUntilReady()));
      const [a, b] = workers;
      assert.ok(a && b);
      assert.deepEqual(await a.triggers.create(trigger), { ...trigger, revision: 1 });
      assert.deepEqual(await b.triggers.get(trigger), { ...trigger, revision: 1 });
      const results = await Promise.all([
        a.triggers.recordDelivery(delivery),
        b.triggers.recordDelivery({ ...delivery, deliveryId: "delivery-b", outcome: "accepted" }),
      ]);
      assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ["duplicate", "inserted"]);
      const [first, second] = results;
      assert.ok(first.outcome !== "not_found" && second.outcome !== "not_found");
      assert.deepEqual(first.delivery, second.delivery);
      assert.deepEqual(await a.triggers.listRecentDeliveries(trigger, 10), [first.delivery]);
      const foreign = { workspaceId: "other", triggerId: trigger.triggerId };
      assert.deepEqual(await b.triggers.recordDelivery({ ...delivery, ...foreign }), { outcome: "not_found" });
      assert.deepEqual(await b.triggers.listRecentDeliveries(foreign, 10), []);
      assert.equal(await b.triggers.update(foreign, 1, trigger), undefined);
      await assert.rejects(
        b.triggers.recordDelivery({ ...delivery, deliveryId: first.delivery.deliveryId, eventId: "another-event" }),
        /trigger_deliveries_pkey/i,
      );
      const verified = await a.triggers.getEnabledWebhookById(trigger.triggerId);
      assert.ok(verified);
      const rotated = await b.triggers.update(trigger, verified.revision, {
        ...trigger,
        secretRef: "keychain:goatcitadel:trigger:trigger-a:rotated",
      });
      assert.ok(rotated);
      const afterRotation = { ...delivery, deliveryId: "after-rotation", eventId: "after-rotation" };
      assert.deepEqual(await a.triggers.recordDelivery(afterRotation, verified.revision), { outcome: "not_found" });
      assert.equal((await a.triggers.recordDelivery(afterRotation, rotated.revision)).outcome, "inserted");
      assert.ok(await b.triggers.update(trigger, rotated.revision, { ...rotated, enabled: false }));
      assert.equal(await a.triggers.getEnabledWebhookById(trigger.triggerId), undefined);
      assert.deepEqual(await a.triggers.recordDelivery(delivery, rotated.revision), { outcome: "not_found" });
      const gmail = await a.triggers.create({ ...trigger, triggerId: "gmail-1", kind: "gmail", secretRef: null });
      assert.deepEqual(await b.triggers.listEnabledGmailTriggers("", 10), [gmail]);
      assert.deepEqual(await b.triggers.listEnabledGmailTriggers(gmail.triggerId, 10), []);
      const mailReceipt = { ...delivery, triggerId: gmail.triggerId, deliveryId: "gmail-receipt" };
      assert.deepEqual(await a.triggers.recordDelivery(mailReceipt, gmail.revision), { outcome: "not_found" });
      assert.equal((await a.triggers.recordDelivery(mailReceipt, gmail.revision, "gmail")).outcome, "inserted");
      assert.equal((await b.triggers.getDelivery(gmail, delivery.eventId))?.deliveryId, "gmail-receipt");
      assert.equal(await b.triggers.getDelivery({ ...gmail, workspaceId: "foreign" }, delivery.eventId), undefined);
      const limited = await a.triggers.create({
        ...gmail,
        triggerId: "dispatch-cap",
        kind: "gmail",
        jobId: "cap-job",
        dailyRunCap: 1,
      });
      const cronJob = await a.cronJobs.upsert({
        jobId: limited.jobId,
        name: "Cap test",
        schedule: "* * * * * UTC",
        action: "agent_turn",
        enabled: true,
        actionConfig: {
          agentTurn: {
            prompt: "Review the approved fixture",
            workspaceId: limited.workspaceId,
            sessionId: "session",
            eventWake: {
              version: 1,
              eventType: "trigger.mail",
              hookId: limited.triggerId,
              workspaceId: limited.workspaceId,
              sourceSessionId: "session",
              timezone: "UTC",
              notBefore: delivery.receivedAt,
            },
          },
        },
      });
      const payloadHash = "a".repeat(64);
      const enqueue = async (deliveryId: string) => {
        await a.triggers.recordDelivery(
          {
            ...delivery,
            workspaceId: limited.workspaceId,
            triggerId: limited.triggerId,
            eventId: deliveryId,
            deliveryId,
            outcome: "accepted",
            evidenceArtifactId: deliveryId,
            reason: "dispatch_pending",
          },
          limited.revision,
          "gmail",
        );
        await a.evidenceEnvelopes.create({
          envelopeId: deliveryId,
          eventKind: "trigger_delivery",
          workspaceId: limited.workspaceId,
          contentHash: payloadHash,
          payloadHash,
          signatureStatus: "unsigned_local",
          metadata: {
            trustLevel: "untrusted_external",
            triggerId: limited.triggerId,
            triggerRevision: limited.revision,
            jobId: cronJob.jobId,
            jobRevision: cronJob.revision,
          },
        });
        return {
          jobId: cronJob.jobId,
          expectedJobRevision: cronJob.revision,
          admissionKey: "event:" + deliveryId,
          scheduledFor: delivery.receivedAt,
          trigger: "manual" as const,
          eventSource: {
            eventId: deliveryId,
            eventType: "trigger.mail" as const,
            workspaceId: limited.workspaceId,
            sourceConnectionId: limited.triggerId,
            payloadHash,
            evidenceArtifactId: deliveryId,
            triggerRevision: limited.revision,
          },
        };
      };
      const one = await enqueue("dispatch-one");
      const two = await enqueue("dispatch-two");
      await assert.rejects(
        a.cronRuns.beginAdmission(
          {
            ...one,
            eventSource: { ...one.eventSource, payloadHash: "b".repeat(64) },
          },
          delivery.receivedAt,
        ),
        /no longer owns this cron admission/,
      );
      const simultaneous = await Promise.all([
        a.cronRuns.beginAdmission(one, delivery.receivedAt),
        b.cronRuns.beginAdmission(two, delivery.receivedAt),
      ]);
      assert.deepEqual(simultaneous.map(({ outcome }) => outcome).sort(), ["begun", "blocked"]);
      const winner = simultaneous.find((result) => result.outcome === "begun");
      assert.ok(winner?.outcome === "begun");
      await a.cronRuns.terminalize(winner.run, { status: "failed", failure: { message: "fixture" } });
      const loser = winner.run.admissionKey === one.admissionKey ? two : one;
      const denied = await Promise.allSettled([
        a.cronRuns.beginAdmission(loser, delivery.receivedAt),
        b.cronRuns.beginAdmission(loser, delivery.receivedAt),
      ]);
      assert.ok(denied.every(({ status }) => status === "rejected"));
      assert.ok(denied.some((result) => result.status === "rejected" && /daily run cap/.test(String(result.reason))));
      const receipt = await a.triggers.getDelivery(limited, loser.eventSource.eventId);
      assert.equal(receipt?.outcome, "rejected");
      assert.equal(receipt?.reason, "daily_run_cap");
      assert.equal((await a.cronRuns.listByJob(cronJob.jobId)).length, 1);
      const tomorrow = new Date(Date.parse(delivery.receivedAt) + 86_400_000).toISOString();
      await assert.rejects(b.cronRuns.beginAdmission(loser, tomorrow), /no longer owns this cron admission/);
      const next = await enqueue("dispatch-next-day");
      assert.equal((await b.cronRuns.beginAdmission(next, tomorrow)).outcome, "begun");
    } finally {
      try {
        await Promise.allSettled(workers.map((worker) => worker.close()));
        await scope.teardown();
      } finally {
        files.cleanup();
      }
    }
  },
);
