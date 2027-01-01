import {
  AGENT_TEST_ACTIVE_STATUSES,
  ConflictError,
  FrozenChatAgentSchema,
  NotFoundError,
  ValidationError,
  readChatTurnFeatureReferences,
  type AgentTestCandidate,
  type AgentTestCase,
  type AgentTestCasePage,
  type AgentTestLevel,
  type AgentTestOutcome,
  type AgentTestResultStatus,
  type AgentTestReview,
  type AgentTestRun,
  type FrozenChatAgent,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

/** One candidate as it is stored, always with its identity. Hiding names is the service's job. */
export interface StoredAgentTestResult {
  resultId: string;
  runId: string;
  position: number;
  sessionId?: string;
  candidate: AgentTestCandidate;
  agent?: FrozenChatAgent;
  status: AgentTestResultStatus;
  outcome?: AgentTestOutcome;
  startedAt?: string;
}

export interface StoredAgentTestRun extends Omit<AgentTestRun, "results"> {
  results: StoredAgentTestResult[];
  /** Renewed while a Gateway is sending this run's candidates. */
  leaseAt: string;
}

export interface NewAgentTestRun extends Pick<
  AgentTestRun,
  "runId" | "workspaceId" | "caseId" | "assignment" | "criteria" | "level" | "blind" | "createdAt"
> {
  actorId?: string;
  results: Array<Pick<StoredAgentTestResult, "resultId" | "candidate" | "agent">>;
}

/** What one hidden test chat runs as. */
export interface AgentTestTurnSetup {
  runId: string;
  resultId: string;
  level: AgentTestLevel;
  candidate: AgentTestCandidate;
  agent?: FrozenChatAgent;
  /** The result hasn't ended or been stopped. */
  active: boolean;
}

interface RunRow {
  run_id: string;
  workspace_id: string;
  case_id: string | null;
  assignment: string;
  criteria_json: string;
  level: AgentTestLevel;
  names_hidden: number | string;
  blind: number | string;
  status: AgentTestRun["status"];
  created_at: string;
  lease_at: string;
  finished_at: string | null;
}

interface ResultRow {
  result_id: string;
  run_id: string;
  position: number | string;
  session_id: string | null;
  candidate_json: string;
  agent_json: string | null;
  status: AgentTestResultStatus;
  outcome_json: string | null;
  started_at: string | null;
}

interface ReviewRow {
  review_id: string;
  run_id: string;
  kind: AgentTestReview["kind"];
  scores_json: string;
  judge_json: string | null;
  created_at: string;
}

interface CaseRow {
  case_id: string;
  workspace_id: string;
  title: string;
  assignment: string;
  criteria_json: string;
  created_at: string;
  updated_at: string;
}

const ACTIVE = AGENT_TEST_ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

/** Tests of agents: saved assignments, runs, one result per candidate, and scores. */
export class AgentTestRepository {
  public constructor(private readonly db: DatabaseClient) {}

  public createRun(run: NewAgentTestRun): StoredAgentTestRun {
    this.db.transaction("immediate", () => {
      this.db
        .prepare(
          `INSERT INTO agent_test_runs (
             run_id, workspace_id, case_id, assignment, criteria_json, level, names_hidden, blind, status, actor_id,
             created_at, lease_at
           ) VALUES (
             @runId, @workspaceId, @caseId, @assignment, @criteriaJson, @level, @blind, @blind, 'running', @actorId,
             @createdAt, @createdAt
           )`,
        )
        .run({
          runId: run.runId,
          workspaceId: run.workspaceId,
          caseId: run.caseId ?? null,
          assignment: run.assignment,
          criteriaJson: JSON.stringify(run.criteria),
          level: run.level,
          blind: run.blind ? 1 : 0,
          actorId: run.actorId ?? null,
          createdAt: run.createdAt,
        });
      run.results.forEach((result, position) => {
        this.db
          .prepare(
            `INSERT INTO agent_test_results (result_id, run_id, position, candidate_json, agent_json, status)
             VALUES (@resultId, @runId, @position, @candidateJson, @agentJson, 'waiting')`,
          )
          .run({
            resultId: result.resultId,
            runId: run.runId,
            position,
            candidateJson: JSON.stringify(result.candidate),
            agentJson: result.agent ? JSON.stringify(result.agent) : null,
          });
      });
    });
    return this.getRun(run.runId);
  }

  public getRun(runId: string): StoredAgentTestRun {
    const row = this.db.prepare("SELECT * FROM agent_test_runs WHERE run_id = ?").get<RunRow>(runId);
    if (!row) throw new NotFoundError({ entity: "Agent test", id: runId });
    return this.toRun(row);
  }

  /** Newest first. */
  public listRuns(workspaceId: string, limit = 50): StoredAgentTestRun[] {
    return this.db
      .prepare(
        "SELECT * FROM agent_test_runs WHERE workspace_id = @workspaceId ORDER BY created_at DESC, run_id LIMIT @limit",
      )
      .all<RunRow>({ workspaceId, limit })
      .map((row) => this.toRun(row));
  }

  public deleteRun(runId: string): void {
    this.db.transaction("immediate", () => {
      for (const table of ["agent_test_reviews", "agent_test_results", "agent_test_runs"])
        this.db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
    });
  }

  /** What the chat was created to test. Admission reads this for every turn of the chat. */
  public findTurnSetup(sessionId: string): AgentTestTurnSetup | undefined {
    const row = this.db
      .prepare(
        `SELECT result.*, run.level AS level FROM agent_test_results AS result
         JOIN agent_test_runs AS run ON run.run_id = result.run_id WHERE result.session_id = ?`,
      )
      .get<ResultRow & { level: AgentTestLevel }>(sessionId);
    if (!row) return undefined;
    const { runId, resultId, candidate, agent, status } = toResult(row);
    const active = AGENT_TEST_ACTIVE_STATUSES.includes(status);
    return { runId, resultId, level: row.level, active, candidate, ...(agent ? { agent } : {}) };
  }

  /** The skills a result's turn was given, from what its admission saved. A result and its turn share one ID. */
  public findSkills(resultId: string): string[] {
    const row = this.db
      .prepare(
        `SELECT feature.references_json AS references_json FROM chat_session_mutation_admissions AS admission
         JOIN chat_turn_feature_references AS feature ON feature.admission_id = admission.admission_id
         WHERE admission.turn_id = ?`,
      )
      .get<{ references_json: string }>(resultId);
    const references = row && readChatTurnFeatureReferences(JSON.parse(row.references_json));
    return references?.selectedSkills?.activatedSkills.map(({ skillId }) => skillId) ?? [];
  }

  /** Ties a waiting result to its chat before anything is sent. False when it was stopped meanwhile. It still waits. */
  public startResult(resultId: string, sessionId: string, startedAt: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE agent_test_results SET session_id = @sessionId, started_at = @startedAt
           WHERE result_id = @resultId AND status = 'waiting' AND session_id IS NULL`,
        )
        .run({ resultId, sessionId, startedAt }).changes === 1
    );
  }

  /**
   * Lets a result's turn run. Call it in the transaction that saves the turn: this and `stopWaiting` change the same
   * row, so either the turn is saved and a stop can see it, or the stop came first and the turn is never saved.
   */
  public admitTurn(resultId: string): void {
    const { changes } = this.db
      .prepare(
        `UPDATE agent_test_results SET status = 'running'
         WHERE result_id = ? AND status = 'waiting' AND session_id IS NOT NULL`,
      )
      .run(resultId);
    if (changes !== 1) throw new ConflictError({ message: "This test has ended. Run a new one." });
  }

  /** Stops a result whose turn hasn't been admitted, so it never will be. False when there is a turn to cancel. */
  public stopWaiting(resultId: string): boolean {
    return (
      this.db
        .prepare("UPDATE agent_test_results SET status = 'stopped' WHERE result_id = ? AND status = 'waiting'")
        .run(resultId).changes === 1
    );
  }

  /** Changes a result that hasn't ended. An ended one never changes again. */
  public updateResult(resultId: string, status: AgentTestResultStatus, outcome?: AgentTestOutcome): boolean {
    return (
      this.db
        .prepare(
          `UPDATE agent_test_results SET status = @status, outcome_json = @outcomeJson
           WHERE result_id = @resultId AND status IN (${ACTIVE})`,
        )
        .run({ resultId, status, outcomeJson: outcome ? JSON.stringify(outcome) : null }).changes === 1
    );
  }

  public renewLease(runId: string, at: string): boolean {
    return (
      this.db
        .prepare("UPDATE agent_test_runs SET lease_at = @at WHERE run_id = @runId AND status = 'running'")
        .run({ runId, at }).changes === 1
    );
  }

  public finishRun(runId: string, status: "finished" | "stopped", at: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE agent_test_runs SET status = @status, finished_at = @at WHERE run_id = @runId AND status = 'running'",
        )
        .run({ runId, status, at }).changes === 1
    );
  }

  /** Saving a person's scores also shows the names. */
  public addReview(runId: string, review: AgentTestReview, actorId?: string): void {
    this.db.transaction("immediate", () => {
      this.db
        .prepare(
          `INSERT INTO agent_test_reviews (review_id, run_id, kind, scores_json, judge_json, actor_id, created_at)
           VALUES (@reviewId, @runId, @kind, @scoresJson, @judgeJson, @actorId, @createdAt)`,
        )
        .run({
          reviewId: review.reviewId,
          runId,
          kind: review.kind,
          scoresJson: JSON.stringify(review.scores),
          judgeJson: review.judge ? JSON.stringify(review.judge) : null,
          actorId: actorId ?? null,
          createdAt: review.createdAt,
        });
      if (review.kind === "person")
        this.db.prepare("UPDATE agent_test_runs SET names_hidden = 0 WHERE run_id = ?").run(runId);
    });
  }

  /** The tokens of the latest finished results at one level, to estimate the next test. */
  public recentTokens(level: AgentTestLevel, limit = 20): Array<{ inputTokens: number; outputTokens: number }> {
    return this.db
      .prepare(
        `SELECT result.outcome_json AS outcome_json FROM agent_test_results AS result
         JOIN agent_test_runs AS run ON run.run_id = result.run_id
         WHERE run.level = @level AND result.status = 'finished' ORDER BY run.created_at DESC LIMIT @limit`,
      )
      .all<{ outcome_json: string | null }>({ level, limit })
      .flatMap((row) => {
        const { inputTokens, outputTokens } = (parse(row.outcome_json) ?? {}) as Partial<AgentTestOutcome>;
        return inputTokens === undefined || outputTokens === undefined ? [] : [{ inputTokens, outputTokens }];
      });
  }

  /** One page, newest first. `after` is the `next` of the page before it, which works even if that test is gone. */
  public listCases(workspaceId: string, after?: string, limit = 50): AgentTestCasePage {
    const cut = after?.indexOf("|") ?? -1;
    if (after && cut < 1) throw new ValidationError({ message: "That page of saved tests can't be read." });
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_test_cases WHERE workspace_id = @workspaceId
         ${after ? "AND (updated_at < @updatedAt OR (updated_at = @updatedAt AND case_id > @caseId))" : ""}
         ORDER BY updated_at DESC, case_id LIMIT @limit`,
      )
      .all<CaseRow>({
        workspaceId,
        limit: limit + 1,
        ...(after ? { updatedAt: after.slice(0, cut), caseId: after.slice(cut + 1) } : {}),
      });
    const items = rows.slice(0, limit).map(toCase);
    const last = items.at(-1);
    return { items, ...(last && rows.length > limit ? { next: `${last.updatedAt}|${last.caseId}` } : {}) };
  }

  public getCase(caseId: string): AgentTestCase {
    const row = this.db.prepare("SELECT * FROM agent_test_cases WHERE case_id = ?").get<CaseRow>(caseId);
    if (!row) throw new NotFoundError({ entity: "Saved test", id: caseId });
    return toCase(row);
  }

  public createCase(input: AgentTestCase, actorId?: string): AgentTestCase {
    this.db
      .prepare(
        `INSERT INTO agent_test_cases (
           case_id, workspace_id, title, assignment, criteria_json, actor_id, created_at, updated_at
         ) VALUES (@caseId, @workspaceId, @title, @assignment, @criteriaJson, @actorId, @createdAt, @updatedAt)`,
      )
      .run({
        caseId: input.caseId,
        workspaceId: input.workspaceId,
        title: input.title,
        assignment: input.assignment,
        criteriaJson: JSON.stringify(input.criteria),
        actorId: actorId ?? null,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      });
    return this.getCase(input.caseId);
  }

  public deleteCase(caseId: string): void {
    const { changes } = this.db.prepare("DELETE FROM agent_test_cases WHERE case_id = ?").run(caseId);
    if (changes !== 1) throw new NotFoundError({ entity: "Saved test", id: caseId });
  }

  private toRun(row: RunRow): StoredAgentTestRun {
    return {
      runId: row.run_id,
      workspaceId: row.workspace_id,
      ...(row.case_id ? { caseId: row.case_id } : {}),
      assignment: row.assignment,
      criteria: JSON.parse(row.criteria_json) as AgentTestRun["criteria"],
      level: row.level,
      blind: Number(row.blind) === 1,
      namesHidden: Number(row.names_hidden) === 1,
      status: row.status,
      createdAt: row.created_at,
      leaseAt: row.lease_at,
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      results: this.db
        .prepare("SELECT * FROM agent_test_results WHERE run_id = ? ORDER BY position")
        .all<ResultRow>(row.run_id)
        .map(toResult),
      reviews: this.db
        .prepare("SELECT * FROM agent_test_reviews WHERE run_id = ? ORDER BY created_at, review_id")
        .all<ReviewRow>(row.run_id)
        .map((review) => ({
          reviewId: review.review_id,
          kind: review.kind,
          scores: JSON.parse(review.scores_json) as AgentTestReview["scores"],
          ...(review.judge_json ? { judge: JSON.parse(review.judge_json) as AgentTestReview["judge"] } : {}),
          createdAt: review.created_at,
        })),
    };
  }
}

function toResult(row: ResultRow): StoredAgentTestResult {
  const agent = row.agent_json === null ? undefined : FrozenChatAgentSchema.safeParse(parse(row.agent_json));
  // Running without the limits it was given would be worse than not running.
  if (agent && !agent.success)
    throw new ConflictError({ message: "This test's agent settings can't be read. Run a new test." });
  const outcome = parse(row.outcome_json) as AgentTestOutcome | undefined;
  return {
    resultId: row.result_id,
    runId: row.run_id,
    position: Number(row.position),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    candidate: JSON.parse(row.candidate_json) as AgentTestCandidate,
    ...(agent ? { agent: agent.data } : {}),
    status: row.status,
    ...(outcome ? { outcome } : {}),
    ...(row.started_at ? { startedAt: row.started_at } : {}),
  };
}

function toCase(row: CaseRow): AgentTestCase {
  return {
    caseId: row.case_id,
    workspaceId: row.workspace_id,
    title: row.title,
    assignment: row.assignment,
    criteria: JSON.parse(row.criteria_json) as AgentTestCase["criteria"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parse(json: string | null): unknown {
  return json === null ? undefined : JSON.parse(json);
}
