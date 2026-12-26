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

  it("changes an item only while it is still as the caller read it, so one of two retries wins", () => {
    const { db, reviews } = createRepo();
    try {
      const read = reviews.add(item("a", 1));
      const claim = (runId: string) => reviews.replace(read, { ...read, status: "retrying", runId, updatedAt: at(2) });
      assert.equal(claim("run-first")?.runId, "run-first");
      assert.equal(claim("run-second"), undefined);
      assert.equal(reviews.get("a")?.runId, "run-first");
      // The same status with another run is a different state too.
      assert.equal(reviews.replace({ ...read, status: "retrying" }, { ...read, status: "resolved" }), undefined);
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
