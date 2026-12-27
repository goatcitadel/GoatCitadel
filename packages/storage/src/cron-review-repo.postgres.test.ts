import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import type { CronReviewItem } from "@goatcitadel/contracts";
import { createPostgresRemoteStorage } from "./postgres/remote-storage.js";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

const at = (minute: number) => `2026-12-25T08:${String(minute).padStart(2, "0")}:00.000Z`;

function item(itemId: string, minute: number, overrides: Partial<CronReviewItem> = {}): CronReviewItem {
  return {
    itemId,
    jobId: "nightly-digest",
    runId: `run-${itemId}`,
    severity: "medium",
    status: "open",
    summary: { trigger: "run_failed", message: "The provider was down." },
    createdAt: at(minute),
    updatedAt: at(minute),
    ...overrides,
  };
}

test(
  "two PostgreSQL storage workers list open items first and let one of two retries win",
  { skip: !connectionString, timeout: 120_000 },
  async () => {
    assert.ok(connectionString);
    const scope = await createRemoteWorkerPostgresTestScope(connectionString, "cron_review_repo");
    const files = new TempSqliteFiles();
    const workers: ReturnType<typeof createPostgresRemoteStorage>[] = [];
    try {
      const url = new URL(connectionString);
      url.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
      for (const id of ["a", "b"]) {
        const dir = path.dirname(files.path(`gc-cron-review-pg-${id}`));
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

      const open = item("open", 1, { diff: { type: "run_failed" } });
      assert.deepEqual(await a.cronReviews.add(open), open);
      await a.cronReviews.add(item("retrying", 2, { status: "retrying" }));
      await a.cronReviews.add(item("resolved", 3, { status: "resolved", resolvedAt: at(3) }));
      const ids = async (limit: number) => (await b.cronReviews.list(limit)).map((row) => row.itemId);
      assert.deepEqual(await ids(2), ["retrying", "open"]);
      assert.deepEqual(await ids(100), ["retrying", "open", "resolved"]);
      assert.deepEqual(
        (await b.cronReviews.listUnsettled()).map((row) => row.itemId),
        ["retrying", "open"],
      );

      // Two runs of a schedule end at once in two processes. They leave one item, whichever comes first.
      for (let round = 0; round < 12; round += 1) {
        const failed = (id: string) =>
          item(`${id}-${round}`, 7, { jobId: `schedule-${round}`, diff: { type: "run_failed" } });
        const saved: CronReviewItem[] = await Promise.all([
          a.cronReviews.addOrRefresh(failed("one")),
          b.cronReviews.addOrRefresh(failed("other")),
        ]);
        assert.equal(new Set(saved.map((row) => row.itemId)).size, 1);
      }
      assert.equal((await a.cronReviews.listUnsettled()).length, 2 + 12);
      const knows = (jobId: string, minute: number) =>
        b.cronReviews.knowsEnd({ jobId, runId: "run-elsewhere", settledAt: at(minute), findingType: "run_failed" });
      assert.deepEqual(await Promise.all([knows("schedule-0", 7), knows("schedule-0", 8), knows("unknown", 7)]), [
        true,
        false,
        false,
      ]);

      const edits = await Promise.all([
        a.cronReviews.replace(open, { ...open, summary: { message: "First edit" } }),
        b.cronReviews.replace(open, { ...open, summary: { message: "Second edit" } }),
      ]);
      assert.equal(edits.filter(Boolean).length, 1);
      const edited = edits.find(Boolean);
      assert.ok(edited);
      assert.deepEqual(await b.cronReviews.addOrRefresh(item("delayed", 0, { diff: open.diff })), edited);

      await a.db.exec(`
        INSERT INTO cron_runs (run_id, job_id, admission_key, execution_generation, trigger_kind, job_revision,
          action, action_snapshot_json, scheduled_for, status, phase, created_at, updated_at, settled_at)
        VALUES ('run-late-retry', 'schedule-late', 'retry', 1, 'force_run', 1, 'run_prompt', '{}',
          '${at(1)}', 'failed', 'settlement', '${at(1)}', '${at(8)}', '${at(2)}')
      `);
      const retry = await a.cronReviews.add(item("late-retry", 8, { jobId: "schedule-late" }));
      const next = item("next", 3, { jobId: "schedule-late" });
      assert.equal(
        await b.cronReviews.knowsEnd({
          jobId: retry.jobId,
          runId: retry.runId,
          settledAt: at(2),
          findingType: "run_failed",
        }),
        false,
      );
      assert.equal(
        await b.cronReviews.knowsEnd({
          jobId: next.jobId,
          runId: next.runId,
          settledAt: at(3),
          findingType: undefined,
        }),
        false,
      );
      assert.equal((await b.cronReviews.addOrRefresh(next)).runId, next.runId);
      assert.equal((await a.cronReviews.addOrRefresh(retry)).runId, next.runId);

      const claim = (worker: typeof a, runId: string) =>
        worker.cronReviews.replace(edited, { ...edited, status: "retrying", runId, updatedAt: at(4) });
      const claims = await Promise.all([claim(a, "run-first"), claim(b, "run-second")]);
      const [claimed] = claims.filter((row) => row !== undefined);
      assert.ok(claimed);
      assert.equal(claims.filter((row) => row !== undefined).length, 1);
      assert.deepEqual(await b.cronReviews.get("open"), claimed);

      const settled: CronReviewItem = {
        ...claimed,
        status: "ignored",
        lastRetry: {
          runId: claimed.runId,
          previousRunId: open.runId,
          startedAt: at(4),
          startedBy: "auth:operator",
          settledAt: at(5),
          outcome: "failed",
          message: "Still down.",
        },
        dismissedAt: at(6),
        dismissedBy: "auth:operator",
        updatedAt: at(6),
      };
      assert.equal(await b.cronReviews.getRunDiff(claimed.runId), undefined);
      assert.deepEqual(await a.cronReviews.replace(claimed, settled, { retryOf: open.runId }), settled);
      assert.deepEqual(await b.cronReviews.get("open"), settled);
      const link = await b.cronReviews.getRunDiff(claimed.runId);
      assert.equal(link?.previousRunId, open.runId);
      assert.deepEqual(link?.diff, { retried: true, previousRunId: open.runId });

      const retrying = await b.cronReviews.get("retrying");
      assert.ok(retrying);
      await a.db.exec("DROP TABLE cron_run_diffs");
      await assert.rejects(
        a.cronReviews.replace(retrying, { ...retrying, status: "resolved" }, { retryOf: "earlier" }),
      );
      assert.equal((await b.cronReviews.get("retrying"))?.status, "retrying");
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
