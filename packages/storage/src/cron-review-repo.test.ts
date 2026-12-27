import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CronReviewItem } from "@goatcitadel/contracts";
import { CronReviewRepository } from "./cron-review-repo.js";
import { createDatabase } from "./sqlite.js";

function createRepo() {
  const db = createDatabase({ dbPath: ":memory:" });
  return { db, reviews: new CronReviewRepository(db) };
}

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

describe("CronReviewRepository", () => {
  it("lists what still needs a person before finished runs, so the limit can't push it out", () => {
    const { db, reviews } = createRepo();
    try {
      reviews.add(item("old-open", 1));
      reviews.add(item("old-retrying", 2, { status: "retrying" }));
      for (let minute = 10; minute < 15; minute += 1)
        reviews.add(item(`done-${minute}`, minute, { status: "resolved", resolvedAt: at(minute) }));
      reviews.add(item("dismissed", 20, { status: "ignored" }));

      const ids = (limit: number) => reviews.list(limit).map((row) => row.itemId);
      assert.deepEqual(ids(3), ["old-retrying", "old-open", "dismissed"]);
      assert.equal(ids(100).length, 8);
      assert.deepEqual(
        reviews.listUnsettled().map((row) => row.itemId),
        ["old-retrying", "old-open"],
      );
    } finally {
      db.close();
    }
  });

  it("keeps a retry and a dismissal apart from what the run itself recorded", () => {
    const { db, reviews } = createRepo();
    try {
      const flagged = reviews.add(item("a", 1, { diff: { type: "run_failed" } }));
      const lastRetry = {
        runId: "run-retry",
        previousRunId: "run-a",
        startedAt: at(5),
        startedBy: "auth:operator",
        settledAt: at(6),
        outcome: "failed" as const,
        message: "Still down.",
      };
      const dismissed = reviews.replace(flagged, {
        ...flagged,
        status: "ignored",
        lastRetry,
        dismissedAt: at(7),
        dismissedBy: "auth:operator",
        updatedAt: at(7),
      });
      assert.deepEqual(dismissed, {
        ...item("a", 1),
        status: "ignored",
        diff: { type: "run_failed" },
        lastRetry,
        dismissedAt: at(7),
        dismissedBy: "auth:operator",
        updatedAt: at(7),
      });
      assert.deepEqual(reviews.get("a"), dismissed);
    } finally {
      db.close();
    }
  });

  it("keeps one open item of a kind per schedule, which the latest run refreshes", () => {
    const { db, reviews } = createRepo();
    try {
      const failed = (itemId: string, minute: number, overrides: Partial<CronReviewItem> = {}) =>
        item(itemId, minute, { diff: { type: "run_failed" }, ...overrides });
      const first = reviews.addOrRefresh(failed("first", 1));
      assert.deepEqual(first, failed("first", 1));
      const lastRetry = {
        runId: "run-first",
        previousRunId: "run-before",
        startedAt: at(1),
        outcome: "failed" as const,
      };
      const retried = reviews.replace(first, { ...first, lastRetry });
      assert.ok(retried);
      assert.equal(reviews.replace(first, { ...first, severity: "high" }), undefined);

      const latest = failed("second", 2, {
        severity: "high",
        summary: { trigger: "run_failed", message: "Still down." },
      });
      const { runId, severity, summary, updatedAt } = latest;
      const refreshed = reviews.addOrRefresh(latest);
      assert.deepEqual(refreshed, { ...retried, runId, severity, summary, updatedAt });
      assert.deepEqual(reviews.addOrRefresh(failed("delayed", 1)), refreshed);

      reviews.addOrRefresh(failed("other-kind", 3, { diff: { type: "watchdog" } }));
      reviews.addOrRefresh(failed("other-schedule", 4, { jobId: "weekly-report" }));
      assert.equal(reviews.list(100).length, 3);
      // Somebody is done with the item, or is retrying it: the next failure is a new thing to look at.
      reviews.replace(refreshed, { ...refreshed, status: "ignored" });
      const next = reviews.addOrRefresh(failed("after-dismissal", 5));
      reviews.replace(next, { ...next, status: "retrying" });
      assert.equal(reviews.addOrRefresh(failed("during-retry", 6)).itemId, "during-retry");
    } finally {
      db.close();
    }
  });

  it("knows whether the queue has dealt with a run's end", () => {
    const { db, reviews } = createRepo();
    try {
      const knows = (runId: string, minute: number, jobId = "nightly-digest") =>
        reviews.knowsEnd({ jobId, runId, settledAt: at(minute), findingType: undefined });
      assert.equal(knows("run-a", 5), false);
      const open = reviews.add(item("a", 5));
      assert.equal(knows("run-a", 5), true);
      assert.equal(knows("run-a", 5, "weekly-report"), false);
      // A run that ended later. The open item doesn't tell about it, until it changes once more.
      assert.equal(knows("run-late", 6), false);
      const retried = reviews.replace(open, { ...open, status: "retrying", runId: "run-retry", updatedAt: at(7) });
      assert.equal(knows("run-late", 6), true);
      // Two clocks can disagree about which came first. What a person has settled stays settled.
      assert.equal(knows("run-retry", 8), false);
      reviews.replace(retried!, { ...retried!, status: "ignored", updatedAt: at(7) });
      assert.equal(knows("run-retry", 8), true);
    } finally {
      db.close();
    }
  });

  it("orders a late retry receipt by the run's settlement instead of the review edit time", () => {
    const { db, reviews } = createRepo();
    try {
      db.exec(`
        INSERT INTO cron_runs (run_id, job_id, admission_key, execution_generation, trigger_kind, job_revision,
          action, action_snapshot_json, scheduled_for, status, phase, created_at, updated_at, settled_at)
        VALUES ('run-retry', 'nightly-digest', 'retry', 1, 'force_run', 1, 'run_prompt', '{}',
          '${at(1)}', 'failed', 'settlement', '${at(1)}', '${at(8)}', '${at(2)}')
      `);
      const retry = reviews.add(item("retry", 8, { diff: { type: "update_review_daily" } }));
      const next = item("next", 3, { diff: { type: "update_review_daily" } });
      assert.equal(
        reviews.knowsEnd({ jobId: retry.jobId, runId: retry.runId, settledAt: at(2), findingType: "run_failed" }),
        false,
      );
      assert.equal(
        reviews.knowsEnd({
          jobId: next.jobId,
          runId: next.runId,
          settledAt: at(3),
          findingType: "update_review_daily",
        }),
        false,
      );
      assert.equal(reviews.addOrRefresh(next).runId, next.runId);
      assert.equal(reviews.addOrRefresh(retry).runId, next.runId);
    } finally {
      db.close();
    }
  });

  it("changes an item only while it is still as the caller read it, so one of two retries wins", () => {
    const { db, reviews } = createRepo();
    try {
      const read = reviews.add(item("a", 1));
      const claim = (runId: string) => reviews.replace(read, { ...read, status: "retrying", runId, updatedAt: at(2) });
      assert.equal(claim("run-first")?.runId, "run-first");
      assert.equal(claim("run-second"), undefined);
      assert.equal(reviews.get("a")?.runId, "run-first");
      // The same status with another run is a different state too, and so is one that was written since.
      assert.equal(reviews.replace({ ...read, status: "retrying" }, { ...read, status: "resolved" }), undefined);
      const claimed = reviews.get("a")!;
      const reported = reviews.replace(claimed, { ...claimed, severity: "high", updatedAt: at(3) });
      assert.equal(reported?.severity, "high");
      assert.equal(reviews.replace(claimed, { ...claimed, status: "resolved", updatedAt: at(4) }), undefined);
      assert.deepEqual(reviews.get("a"), reported);
    } finally {
      db.close();
    }
  });

  it("links a retried run to the one before it together with the item, or changes neither", () => {
    const { db, reviews } = createRepo();
    try {
      const read = reviews.add(item("a", 1, { status: "retrying", runId: "run-retry" }));
      const settled = { ...read, status: "resolved" as const, resolvedAt: at(9), updatedAt: at(9) };
      assert.equal(reviews.getRunDiff("run-retry"), undefined);
      reviews.replace(read, settled, { retryOf: "run-a" });
      const link = reviews.getRunDiff("run-retry");
      assert.equal(link?.previousRunId, "run-a");
      assert.deepEqual(link?.diff, { retried: true, previousRunId: "run-a" });
      assert.equal(link?.createdAt, at(9));

      const other = reviews.add(item("b", 2, { status: "retrying", runId: "run-other" }));
      db.exec("DROP TABLE cron_run_diffs");
      assert.throws(() => reviews.replace(other, { ...other, status: "resolved" }, { retryOf: "run-b" }));
      assert.equal(reviews.get("b")?.status, "retrying");
    } finally {
      db.close();
    }
  });

  it("still lists a row whose saved details can't be read", () => {
    const { db, reviews } = createRepo();
    try {
      reviews.add(item("a", 1, { diff: { changed: true } }));
      db.prepare("UPDATE cron_review_items SET summary_json = ?, diff_json = ? WHERE item_id = 'a'").run(
        "{broken",
        "[1]",
      );
      const row = reviews.get("a");
      assert.deepEqual(row?.summary, {});
      assert.deepEqual(row?.diff, {});
      assert.equal(row?.lastRetry, undefined);
    } finally {
      db.close();
    }
  });
});
