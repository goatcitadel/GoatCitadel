import { randomUUID } from "node:crypto";
import type { CronReviewItem, CronRunDiff } from "@goatcitadel/contracts";
import { isPlainRecord } from "./cron-run-validation.js";
import type { DatabaseClient } from "./db.js";
import { safeJsonParse } from "./safe-json.js";

interface CronReviewRow {
  item_id: string;
  job_id: string;
  run_id: string;
  severity: CronReviewItem["severity"];
  status: CronReviewItem["status"];
  summary_json: string;
  diff_json: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

interface CronRunDiffRow {
  diff_id: string;
  run_id: string;
  previous_run_id: string | null;
  diff_json: string;
  created_at: string;
}

/** What people did with an item shares the summary column under this key, so neither database needs a migration. */
const HANDLING_KEY = "$handling";
type CronReviewHandling = Pick<CronReviewItem, "lastRetry" | "dismissedAt" | "dismissedBy">;

/** The scheduler's review queue: runs that need a person, and a finished row for each ordinary run. */
export class CronReviewRepository {
  private readonly getStmt;
  private readonly listStmt;
  private readonly listUnsettledStmt;
  private readonly knowsEndStmt;
  private readonly runTimeStmt;
  private readonly insertStmt;
  private readonly replaceStmt;
  private readonly insertDiffStmt;
  private readonly getDiffStmt;

  public constructor(private readonly db: DatabaseClient) {
    this.getStmt = db.prepare("SELECT * FROM cron_review_items WHERE item_id = ?");
    // Unsettled items first: the limit must never hide one behind newer finished runs.
    this.listStmt = db.prepare(`
      SELECT * FROM cron_review_items
      ORDER BY CASE WHEN status IN ('open', 'retrying') THEN 0 ELSE 1 END, updated_at DESC, item_id
      LIMIT ?
    `);
    // Not by schedule or run: those have a row for every ordinary run, and only the status has an index that skips them.
    this.listUnsettledStmt = db.prepare(`
      SELECT * FROM cron_review_items
      WHERE status IN ('open', 'retrying')
      ORDER BY updated_at DESC, item_id
    `);
    this.knowsEndStmt = db.prepare(`
      SELECT item.diff_json FROM cron_review_items AS item
      LEFT JOIN cron_runs AS run ON run.run_id = item.run_id AND run.job_id = item.job_id
      WHERE item.job_id = @jobId
        AND (COALESCE(run.settled_at, run.updated_at, item.updated_at) >= @settledAt
          OR (item.run_id = @runId AND item.status NOT IN ('open', 'retrying')))
    `);
    this.runTimeStmt = db.prepare(`
      SELECT COALESCE(settled_at, updated_at) AS recorded_at FROM cron_runs WHERE run_id = @runId AND job_id = @jobId
    `);
    this.insertStmt = db.prepare(`
      INSERT INTO cron_review_items (
        item_id, job_id, run_id, severity, status, summary_json, diff_json, created_at, updated_at, resolved_at
      ) VALUES (
        @itemId, @jobId, @runId, @severity, @status, @summaryJson, @diffJson, @createdAt, @updatedAt, @resolvedAt
      )
    `);
    this.replaceStmt = db.prepare(`
      UPDATE cron_review_items
      SET run_id = @runId,
          severity = @severity,
          status = @status,
          summary_json = @summaryJson,
          diff_json = @diffJson,
          updated_at = @updatedAt,
          resolved_at = @resolvedAt
      WHERE item_id = @itemId
        AND status = @readStatus AND run_id = @readRunId AND updated_at = @readUpdatedAt
        AND severity = @readSeverity AND summary_json = @readSummaryJson
        AND diff_json IS NOT DISTINCT FROM @readDiffJson
        AND resolved_at IS NOT DISTINCT FROM @readResolvedAt
    `);
    this.insertDiffStmt = db.prepare(`
      INSERT INTO cron_run_diffs (diff_id, run_id, previous_run_id, diff_json, created_at)
      VALUES (@diffId, @runId, @previousRunId, @diffJson, @createdAt)
    `);
    this.getDiffStmt = db.prepare(`
      SELECT * FROM cron_run_diffs
      WHERE run_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `);
  }

  public get(itemId: string): CronReviewItem | undefined {
    const row = this.getStmt.get<CronReviewRow>(itemId);
    return row ? mapRow(row) : undefined;
  }

  public list(limit: number): CronReviewItem[] {
    return this.listStmt.all<CronReviewRow>(limit).map(mapRow);
  }

  /** Every item still open or being retried. */
  public listUnsettled(): CronReviewItem[] {
    return this.listUnsettledStmt.all<CronReviewRow>().map(mapRow);
  }

  public add(item: CronReviewItem): CronReviewItem {
    this.insertStmt.run({ ...writableFields(item), itemId: item.itemId, jobId: item.jobId, createdAt: item.createdAt });
    return this.get(item.itemId)!;
  }

  /**
   * Adds an open item, or refreshes the one its schedule already has of that kind. It is one step, so two runs that end
   * at once share an item.
   */
  public addOrRefresh(item: CronReviewItem): CronReviewItem {
    return this.db.transaction("immediate", () => {
      if (this.db.dialect === "postgres") {
        // Two transactions can look at once there, and neither would see the item that the other is about to add.
        this.db
          .prepare("SELECT pg_advisory_xact_lock(hashtextextended(@jobId, 544)) AS locked")
          .get({ jobId: item.jobId });
      }
      const same = this.listUnsettled().find(
        ({ status, jobId, diff }) => status === "open" && jobId === item.jobId && diff?.type === item.diff?.type,
      );
      if (same && this.runTime(item) < this.runTime(same)) return same;
      const { runId, severity, summary, diff, updatedAt } = item;
      const refreshed = same && this.replace(same, { ...same, runId, severity, summary, diff, updatedAt });
      return refreshed ?? this.add(item);
    });
  }

  /** Review edits can change updatedAt independently of the run that the item represents. */
  private runTime({ runId, jobId, updatedAt }: CronReviewItem): number {
    const run = this.runTimeStmt.get<{ recorded_at: string }>({ runId, jobId });
    return Date.parse(run?.recorded_at ?? updatedAt);
  }

  /** Whether the queue already represents this kind of finding for this run or a later one. */
  public knowsEnd(run: { jobId: string; runId: string; settledAt: string; findingType: string | undefined }): boolean {
    const { jobId, runId, settledAt, findingType } = run;
    return this.knowsEndStmt
      .all<Pick<CronReviewRow, "diff_json">>({ jobId, runId, settledAt })
      .some(({ diff_json }) => (diff_json ? parseRecord(diff_json).type : undefined) === findingType);
  }

  /**
   * Replaces an item, but only while it is still as the caller read it: of two changes at once the second gets nothing.
   * `retryOf` also links the item's run to the one it retried.
   */
  public replace(
    read: CronReviewItem,
    next: CronReviewItem,
    options: { retryOf?: string } = {},
  ): CronReviewItem | undefined {
    return this.db.transaction("immediate", () => {
      const readFields = writableFields(read);
      const changed = this.replaceStmt.run({
        ...writableFields(next),
        itemId: read.itemId,
        readStatus: read.status,
        readRunId: read.runId,
        readUpdatedAt: read.updatedAt,
        readSeverity: readFields.severity,
        readSummaryJson: readFields.summaryJson,
        readDiffJson: readFields.diffJson,
        readResolvedAt: readFields.resolvedAt,
      });
      if (changed.changes === 0) return undefined;
      if (options.retryOf) {
        this.insertDiffStmt.run({
          diffId: randomUUID(),
          runId: next.runId,
          previousRunId: options.retryOf,
          diffJson: JSON.stringify({ retried: true, previousRunId: options.retryOf }),
          createdAt: next.updatedAt,
        });
      }
      return this.get(read.itemId);
    });
  }

  public getRunDiff(runId: string): CronRunDiff | undefined {
    const row = this.getDiffStmt.get<CronRunDiffRow>(runId);
    return row
      ? {
          diffId: row.diff_id,
          runId: row.run_id,
          previousRunId: row.previous_run_id ?? undefined,
          diff: parseRecord(row.diff_json),
          createdAt: row.created_at,
        }
      : undefined;
  }
}

function writableFields(item: CronReviewItem) {
  const handling: CronReviewHandling = {
    ...(item.lastRetry ? { lastRetry: item.lastRetry } : {}),
    ...(item.dismissedAt ? { dismissedAt: item.dismissedAt } : {}),
    ...(item.dismissedBy ? { dismissedBy: item.dismissedBy } : {}),
  };
  return {
    runId: item.runId,
    severity: item.severity,
    status: item.status,
    summaryJson: JSON.stringify(
      Object.keys(handling).length ? { ...item.summary, [HANDLING_KEY]: handling } : item.summary,
    ),
    diffJson: item.diff ? JSON.stringify(item.diff) : null,
    updatedAt: item.updatedAt,
    resolvedAt: item.resolvedAt ?? null,
  };
}

function mapRow(row: CronReviewRow): CronReviewItem {
  const { [HANDLING_KEY]: handling, ...summary } = parseRecord(row.summary_json);
  return {
    itemId: row.item_id,
    jobId: row.job_id,
    runId: row.run_id,
    severity: row.severity,
    status: row.status,
    summary,
    ...(row.diff_json ? { diff: parseRecord(row.diff_json) } : {}),
    ...(isPlainRecord(handling) ? (handling as CronReviewHandling) : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  };
}

function parseRecord(value: string): Record<string, unknown> {
  const parsed = safeJsonParse<unknown>(value, undefined);
  return isPlainRecord(parsed) ? parsed : {};
}
