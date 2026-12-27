import {
  NotFoundError,
  type ReviewFindingRecord,
  type ReviewModelReceipt,
  type ReviewProjectDetails,
  type ReviewRunRecord,
} from "@goatcitadel/contracts";
import type { DatabaseClient, DbStatement } from "./db.js";
import { safeJsonParse } from "./safe-json.js";

const UNFINISHED = "status IN ('queued', 'running')";

interface StructuredReviewRunRow {
  review_run_id: string;
  source: ReviewRunRecord["source"];
  status: ReviewRunRecord["status"];
  root_path: string;
  reviewed_sha: string;
  diff_hash: string;
  changed_files_json: string;
  reviewer_roster_json: string;
  preflight_json: string;
  model_receipts_json: string;
  created_at: string;
  finished_at: string | null;
  error: string | null;
}

interface StructuredReviewFindingRow {
  finding_id: string;
  review_run_id: string;
  record_json: string;
  status: ReviewFindingRecord["status"];
  linked_task_id: string | null;
  fix_approval_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReviewRunEnding {
  status: Exclude<ReviewRunRecord["status"], "queued" | "running">;
  finishedAt: string;
  error?: string;
}

export class StructuredReviewRepository {
  private readonly createRunStmt: DbStatement;
  private readonly getRunStmt: DbStatement;
  private readonly listRunsStmt: DbStatement;
  private readonly listProjectRunsStmt: DbStatement;
  private readonly listUnfinishedProjectRunsStmt: DbStatement;
  private readonly lockProjectStmt: DbStatement;
  private readonly lockRunStmt: DbStatement;
  private readonly updateRunStmt: DbStatement;
  private readonly saveProgressStmt: DbStatement;
  private readonly endRunStmt: DbStatement;
  private readonly createFindingStmt: DbStatement;
  private readonly getFindingStmt: DbStatement;
  private readonly listFindingsStmt: DbStatement;
  private readonly updateFindingStmt: DbStatement;

  public constructor(private readonly db: DatabaseClient) {
    this.createRunStmt = db.prepare(`
      INSERT INTO structured_review_runs (
        review_run_id, source, status, root_path, reviewed_sha, diff_hash, changed_files_json,
        reviewer_roster_json, preflight_json, model_receipts_json, created_at, finished_at, error
      ) VALUES (
        @reviewRunId, @source, @status, @rootPath, @reviewedSha, @diffHash, @changedFilesJson,
        @reviewerRosterJson, @preflightJson, @modelReceiptsJson, @createdAt, @finishedAt, @error
      )
    `);
    this.getRunStmt = db.prepare("SELECT * FROM structured_review_runs WHERE review_run_id = ?");
    this.listRunsStmt = db.prepare("SELECT * FROM structured_review_runs ORDER BY created_at DESC LIMIT @limit");
    this.listProjectRunsStmt = db.prepare(
      "SELECT * FROM structured_review_runs WHERE preflight_json LIKE @pattern ESCAPE '\\' ORDER BY created_at DESC LIMIT @limit",
    );
    this.listUnfinishedProjectRunsStmt = db.prepare(`
      SELECT * FROM structured_review_runs
      WHERE ${UNFINISHED} AND preflight_json LIKE @pattern ESCAPE '\\'
      ORDER BY created_at DESC
    `);
    const lock = db.dialect === "postgres" ? " FOR UPDATE" : "";
    this.lockProjectStmt = db.prepare(`SELECT project_id FROM chat_projects WHERE project_id = ?${lock}`);
    this.lockRunStmt = db.prepare(`SELECT status FROM structured_review_runs WHERE review_run_id = ?${lock}`);
    this.updateRunStmt = db.prepare(`
      UPDATE structured_review_runs SET
        status = @status,
        model_receipts_json = @modelReceiptsJson,
        finished_at = @finishedAt,
        error = @error
      WHERE review_run_id = @reviewRunId
    `);
    this.saveProgressStmt = db.prepare(`
      UPDATE structured_review_runs SET status = 'running', model_receipts_json = @modelReceiptsJson
      WHERE review_run_id = @reviewRunId AND ${UNFINISHED}
    `);
    this.endRunStmt = db.prepare(`
      UPDATE structured_review_runs SET status = @status, finished_at = @finishedAt, error = @error
      WHERE review_run_id = @reviewRunId AND ${UNFINISHED}
    `);
    this.createFindingStmt = db.prepare(`
      INSERT INTO structured_review_findings (
        finding_id, review_run_id, record_json, status, linked_task_id, fix_approval_id, created_at, updated_at
      ) VALUES (
        @findingId, @reviewRunId, @recordJson, @status, @linkedTaskId, @fixApprovalId, @createdAt, @updatedAt
      )
    `);
    this.getFindingStmt = db.prepare("SELECT * FROM structured_review_findings WHERE finding_id = ?");
    this.listFindingsStmt = db.prepare(
      "SELECT * FROM structured_review_findings WHERE review_run_id = ? ORDER BY created_at ASC",
    );
    this.updateFindingStmt = db.prepare(`
      UPDATE structured_review_findings SET
        record_json = @recordJson,
        status = @status,
        linked_task_id = @linkedTaskId,
        fix_approval_id = @fixApprovalId,
        updated_at = @updatedAt
      WHERE finding_id = @findingId
    `);
  }

  public createRun(record: ReviewRunRecord): ReviewRunRecord {
    this.createRunStmt.run({
      reviewRunId: record.reviewRunId,
      source: record.source,
      status: record.status,
      rootPath: record.rootPath,
      reviewedSha: record.reviewedSha,
      diffHash: record.diffHash,
      changedFilesJson: JSON.stringify(record.changedFiles),
      reviewerRosterJson: JSON.stringify(record.reviewerRoster),
      preflightJson: JSON.stringify({ ...record.preflight, ...(record.project ? { project: record.project } : {}) }),
      modelReceiptsJson: JSON.stringify(record.modelReceipts),
      createdAt: record.createdAt,
      finishedAt: record.finishedAt ?? null,
      error: record.error ?? null,
    });
    return { ...record, findings: [...record.findings] };
  }

  public getRun(reviewRunId: string): ReviewRunRecord | undefined {
    const row = mapRunRow(this.getRunStmt.get(reviewRunId));
    return row ? { ...row, findings: this.listFindings(reviewRunId) } : undefined;
  }

  public listRuns(limit = 50): ReviewRunRecord[] {
    return this.withFindings(this.listRunsStmt.all({ limit: boundedLimit(limit, 200) }));
  }

  /** Reviews of one project's folder, newest first. The project is part of the run's saved start record. */
  public listProjectRuns(projectId: string, limit = 50): ReviewRunRecord[] {
    const rows = this.listProjectRunsStmt.all({ pattern: patternOf(projectId), limit: boundedLimit(limit, 200) });
    return this.withFindings(rows).filter((run) => run.project?.projectId === projectId);
  }

  /** Every review of the project that is saved as waiting or running, however many newer ones there are. */
  public listUnfinishedProjectRuns(projectId: string): ReviewRunRecord[] {
    const rows = this.listUnfinishedProjectRunsStmt.all({ pattern: patternOf(projectId) });
    return this.withFindings(rows).filter((run) => run.project?.projectId === projectId);
  }

  /**
   * Saves a new review of a project, or nothing and false while another one of that project is unfinished. It is one
   * step, so of several starts at once, in whichever processes, only one gets the project.
   */
  public createProjectRun(record: ReviewRunRecord & { project: ReviewProjectDetails }): boolean {
    const { projectId } = record.project;
    return this.db.transaction("immediate", () => {
      // Two transactions can look at once in PostgreSQL, and neither would see the review that the other is about to
      // save. The project's row makes them take turns, and makes a start and the project's deletion do so too.
      if (!this.lockProjectStmt.get(projectId)) throw new NotFoundError({ entity: "Chat project", id: projectId });
      if (this.listUnfinishedProjectRuns(projectId).length > 0) return false;
      this.createRun(record);
      return true;
    });
  }

  private withFindings(rows: unknown): ReviewRunRecord[] {
    return toRows<StructuredReviewRunRow>(rows).flatMap((row) => {
      const mapped = mapRunRow(row);
      return mapped ? [{ ...mapped, findings: this.listFindings(mapped.reviewRunId) }] : [];
    });
  }

  public updateRun(
    reviewRunId: string,
    patch: Pick<ReviewRunRecord, "status" | "modelReceipts"> & Partial<Pick<ReviewRunRecord, "finishedAt" | "error">>,
  ): ReviewRunRecord | undefined {
    this.updateRunStmt.run({
      reviewRunId,
      status: patch.status,
      modelReceiptsJson: JSON.stringify(patch.modelReceipts),
      finishedAt: patch.finishedAt ?? null,
      error: patch.error ?? null,
    });
    return this.getRun(reviewRunId);
  }

  /** Saves how far a review has come, or nothing and false when it has ended. */
  public saveProgress(reviewRunId: string, modelReceipts: readonly ReviewModelReceipt[]): boolean {
    const modelReceiptsJson = JSON.stringify(modelReceipts);
    return this.saveProgressStmt.run({ reviewRunId, modelReceiptsJson }).changes > 0;
  }

  /** Ends a review, or changes nothing and is false when it has already ended: only the first of two endings counts. */
  public endRun(reviewRunId: string, { status, finishedAt, error }: ReviewRunEnding): boolean {
    return this.endRunStmt.run({ reviewRunId, status, finishedAt, error: error ?? null }).changes > 0;
  }

  /** Saves all that a model of a review found, or nothing and false when that review no longer runs. */
  public addFindings(reviewRunId: string, records: readonly ReviewFindingRecord[]): boolean {
    return this.writeWhileRunning(reviewRunId, () => {
      for (const record of records) this.createFinding({ ...record, reviewRunId });
    });
  }

  /** Puts a finding aside for a later model of its review, or changes nothing and is false when that no longer runs. */
  public rejectFinding(
    reviewRunId: string,
    findingId: string,
    rejectedBy: NonNullable<ReviewFindingRecord["rejectedBy"]>,
    updatedAt: string,
  ): boolean {
    return this.writeWhileRunning(reviewRunId, () => {
      const finding = this.getFinding(findingId);
      if (finding?.reviewRunId !== reviewRunId) throw new NotFoundError({ entity: "Finding", id: findingId });
      this.updateFinding({ ...finding, status: "dismissed", rejectedBy, updatedAt });
    });
  }

  /** The review's row stays locked until the write is saved, so an ending comes before this check or after the write. */
  private writeWhileRunning(reviewRunId: string, write: () => void): boolean {
    return this.db.transaction("immediate", () => {
      const run = this.lockRunStmt.get<Pick<StructuredReviewRunRow, "status">>(reviewRunId);
      if (run?.status !== "running") return false;
      write();
      return true;
    });
  }

  public createFinding(record: ReviewFindingRecord): ReviewFindingRecord {
    this.createFindingStmt.run(serializeFinding(record));
    return record;
  }

  public getFinding(findingId: string): ReviewFindingRecord | undefined {
    return mapFindingRow(this.getFindingStmt.get(findingId));
  }

  public listFindings(reviewRunId: string): ReviewFindingRecord[] {
    return toRows<StructuredReviewFindingRow>(this.listFindingsStmt.all(reviewRunId)).flatMap((row) => {
      const mapped = mapFindingRow(row);
      return mapped ? [mapped] : [];
    });
  }

  public updateFinding(record: ReviewFindingRecord): ReviewFindingRecord {
    this.updateFindingStmt.run({
      findingId: record.findingId,
      recordJson: JSON.stringify(record),
      status: record.status,
      linkedTaskId: record.linkedTaskId ?? null,
      fixApprovalId: record.fixApprovalId ?? null,
      updatedAt: record.updatedAt,
    });
    return record;
  }
}

/** Matches the saved start record of a review of this project. */
function patternOf(projectId: string): string {
  const savedPair = JSON.stringify({ projectId }).slice(1, -1);
  return `%${savedPair.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`;
}

function mapRunRow(value: unknown): Omit<ReviewRunRecord, "findings"> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as StructuredReviewRunRow;
  const modelReceipts = safeJsonParse<ReviewRunRecord["modelReceipts"]>(row.model_receipts_json, []);
  const { project, ...preflightCandidate } = safeJsonParse<
    Record<string, unknown> & { project?: ReviewRunRecord["project"] }
  >(row.preflight_json, {});
  const preflight =
    typeof preflightCandidate.participantCount === "number"
      ? (preflightCandidate as NonNullable<ReviewRunRecord["preflight"]>)
      : undefined;
  return {
    reviewRunId: row.review_run_id,
    source: row.source,
    status: row.status,
    rootPath: row.root_path,
    reviewedSha: row.reviewed_sha,
    diffHash: row.diff_hash,
    changedFiles: safeJsonParse<string[]>(row.changed_files_json, []),
    reviewerRoster: safeJsonParse<string[]>(row.reviewer_roster_json, []),
    preflight,
    ...(project ? { project } : {}),
    modelReceipts,
    assemblyRunId: modelReceipts.find((receipt) => receipt.runId)?.runId,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? undefined,
    error: row.error ?? undefined,
  };
}

function mapFindingRow(value: unknown): ReviewFindingRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as StructuredReviewFindingRow;
  const record = safeJsonParse<ReviewFindingRecord | undefined>(row.record_json, undefined);
  if (!record) return undefined;
  return {
    ...record,
    status: row.status,
    linkedTaskId: row.linked_task_id ?? undefined,
    fixApprovalId: row.fix_approval_id ?? undefined,
    updatedAt: row.updated_at,
  };
}

function serializeFinding(record: ReviewFindingRecord): Record<string, unknown> {
  return {
    findingId: record.findingId,
    reviewRunId: record.reviewRunId,
    recordJson: JSON.stringify(record),
    status: record.status,
    linkedTaskId: record.linkedTaskId ?? null,
    fixApprovalId: record.fixApprovalId ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toRows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function boundedLimit(value: number, maximum: number): number {
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}
