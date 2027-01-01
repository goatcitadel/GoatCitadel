import type { DatabaseClient } from "./db.js";
import { CHAT_TURN_ACTIVE_STATUSES, NotFoundError, turnMaySaveMemory } from "@goatcitadel/contracts";
import type {
  ChatCapabilityUpgradeSuggestion,
  ChatCitationRecord,
  ChatExecutionPlanRecord,
  ChatMode,
  ChatOrchestrationSummary,
  ChatSpecialistCandidateSuggestionRecord,
  ChatThinkingLevel,
  ChatTurnBranchKind,
  ChatTurnTraceRecord,
  ChatUserInputPromptRecord,
  ChatWebMode,
  ChatTurnMemoryMode,
} from "@goatcitadel/contracts";

interface ChatTurnTraceRow {
  turn_id: string;
  session_id: string;
  user_message_id: string;
  parent_turn_id: string | null;
  branch_kind: ChatTurnBranchKind;
  source_turn_id: string | null;
  assistant_message_id: string | null;
  execution_plan_id: string | null;
  status: ChatTurnTraceRecord["status"];
  mode: ChatMode;
  model: string | null;
  web_mode: ChatWebMode;
  memory_mode: ChatTurnMemoryMode;
  thinking_level: ChatThinkingLevel;
  routing_json: string;
  retrieval_json: string | null;
  reflection_json: string | null;
  proactive_json: string | null;
  completion_json: string | null;
  durable_json: string | null;
  orchestration_json: string | null;
  guidance_json: string | null;
  loop_guard_json: string | null;
  pending_user_input_json: string | null;
  citations_json: string | null;
  capability_upgrade_suggestions_json: string | null;
  specialist_candidate_suggestions_json: string | null;
  failure_json: string | null;
  reasoning_text?: string | null;
  capability_snapshot_id: string | null;
  capability_profile_id: string | null;
  capability_profile_hash: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface ChatTurnTraceCreateInput {
  turnId: string;
  sessionId: string;
  userMessageId: string;
  parentTurnId?: string;
  branchKind?: ChatTurnBranchKind;
  sourceTurnId?: string;
  assistantMessageId?: string;
  executionPlanId?: string;
  status?: ChatTurnTraceRecord["status"];
  mode: ChatMode;
  model?: string;
  webMode: ChatWebMode;
  memoryMode: ChatTurnMemoryMode;
  thinkingLevel: ChatThinkingLevel;
  speedMode?: ChatTurnTraceRecord["speedMode"];
  subagentPolicy?: ChatTurnTraceRecord["subagentPolicy"];
  fullWebAccess?: ChatTurnTraceRecord["fullWebAccess"];
  effectiveToolAutonomy?: ChatTurnTraceRecord["effectiveToolAutonomy"];
  routing?: ChatTurnTraceRecord["routing"];
  retrieval?: ChatTurnTraceRecord["retrieval"];
  reflection?: ChatTurnTraceRecord["reflection"];
  proactive?: ChatTurnTraceRecord["proactive"];
  completion?: ChatTurnTraceRecord["completion"];
  durable?: ChatTurnTraceRecord["durable"];
  orchestration?: ChatOrchestrationSummary;
  guidance?: ChatTurnTraceRecord["guidance"];
  loopGuard?: ChatTurnTraceRecord["loopGuard"];
  pendingUserInput?: ChatUserInputPromptRecord | null;
  citations?: ChatCitationRecord[];
  capabilityUpgradeSuggestions?: ChatCapabilityUpgradeSuggestion[];
  specialistCandidateSuggestions?: ChatSpecialistCandidateSuggestionRecord[];
  failure?: ChatTurnTraceRecord["failure"];
  capabilitySnapshotId?: string;
  capabilityProfileId?: string;
  capabilityProfileHash?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ChatTurnTracePatchInput {
  parentTurnId?: string;
  branchKind?: ChatTurnBranchKind;
  sourceTurnId?: string;
  assistantMessageId?: string;
  executionPlanId?: string;
  status?: ChatTurnTraceRecord["status"];
  model?: string;
  effectiveToolAutonomy?: ChatTurnTraceRecord["effectiveToolAutonomy"];
  routing?: ChatTurnTraceRecord["routing"];
  retrieval?: ChatTurnTraceRecord["retrieval"];
  reflection?: ChatTurnTraceRecord["reflection"];
  proactive?: ChatTurnTraceRecord["proactive"];
  completion?: ChatTurnTraceRecord["completion"];
  durable?: ChatTurnTraceRecord["durable"];
  orchestration?: ChatOrchestrationSummary;
  guidance?: ChatTurnTraceRecord["guidance"];
  loopGuard?: ChatTurnTraceRecord["loopGuard"];
  pendingUserInput?: ChatUserInputPromptRecord | null;
  citations?: ChatCitationRecord[];
  capabilityUpgradeSuggestions?: ChatCapabilityUpgradeSuggestion[];
  specialistCandidateSuggestions?: ChatSpecialistCandidateSuggestionRecord[];
  failure?: ChatTurnTraceRecord["failure"];
  /** Streamed model reasoning, already redacted and capped by the caller. Written only by patches, never on create. */
  reasoning?: string;
  capabilitySnapshotId?: string;
  capabilityProfileId?: string;
  capabilityProfileHash?: string;
  finishedAt?: string;
}

export class ChatTurnTraceRepository {
  private readonly getStmt;
  private readonly getForUpdateStmt;
  private readonly insertStmt;
  private readonly patchStmt;
  private readonly patchIfStatusStmt;
  private readonly listBySessionStmt;
  private readonly findByUserMessageIdStmt;
  private readonly listLineageFromStmt;
  private readonly listCompletedSinceStmt;
  private readonly listActiveStmt;
  private readonly listActivePageStmt;
  private readonly deleteByTurnIdsStmtCache = new Map<number, ReturnType<DatabaseClient["prepare"]>>();
  private readonly listSiblingsByParentTurnIdsStmtCache = new Map<number, ReturnType<DatabaseClient["prepare"]>>();
  private readonly getByTurnIdsStmtCache = new Map<number, ReturnType<DatabaseClient["prepare"]>>();
  private readonly activitySummaryStmtCache = new Map<
    number,
    { latest: ReturnType<DatabaseClient["prepare"]>; counts: ReturnType<DatabaseClient["prepare"]> }
  >();

  public constructor(private readonly db: DatabaseClient) {
    this.getStmt = db.prepare("SELECT * FROM chat_turn_traces WHERE turn_id = ?");
    this.getForUpdateStmt = db.prepare(
      `SELECT * FROM chat_turn_traces WHERE turn_id = ?${db.dialect === "postgres" ? " FOR UPDATE" : ""}`,
    );
    this.insertStmt = db.prepare(`
      INSERT INTO chat_turn_traces (
        turn_id, session_id, user_message_id, parent_turn_id, branch_kind, source_turn_id,
        assistant_message_id, execution_plan_id, status, mode, model, web_mode, memory_mode, thinking_level,
        routing_json, retrieval_json, reflection_json, proactive_json, completion_json, durable_json,
        orchestration_json, guidance_json, loop_guard_json, pending_user_input_json, citations_json,
        failure_json, capability_snapshot_id, capability_profile_id, capability_profile_hash,
        capability_upgrade_suggestions_json, specialist_candidate_suggestions_json, started_at, finished_at
      ) VALUES (
        @turnId, @sessionId, @userMessageId, @parentTurnId, @branchKind, @sourceTurnId,
        @assistantMessageId, @executionPlanId, @status, @mode, @model, @webMode, @memoryMode, @thinkingLevel,
        @routingJson, @retrievalJson, @reflectionJson, @proactiveJson, @completionJson, @durableJson,
        @orchestrationJson, @guidanceJson, @loopGuardJson, @pendingUserInputJson, @citationsJson,
        @failureJson, @capabilitySnapshotId, @capabilityProfileId, @capabilityProfileHash,
        @capabilityUpgradeSuggestionsJson, @specialistCandidateSuggestionsJson, @startedAt, @finishedAt
      )
      ON CONFLICT(turn_id) DO NOTHING
    `);
    this.patchStmt = db.prepare(`
      UPDATE chat_turn_traces
      SET
        parent_turn_id = @parentTurnId,
        branch_kind = @branchKind,
        source_turn_id = @sourceTurnId,
        assistant_message_id = @assistantMessageId,
        execution_plan_id = @executionPlanId,
        status = @status,
        model = @model,
        routing_json = @routingJson,
        retrieval_json = @retrievalJson,
        reflection_json = @reflectionJson,
        proactive_json = @proactiveJson,
        completion_json = @completionJson,
        durable_json = @durableJson,
        orchestration_json = @orchestrationJson,
        guidance_json = @guidanceJson,
        loop_guard_json = @loopGuardJson,
        pending_user_input_json = @pendingUserInputJson,
        citations_json = @citationsJson,
        failure_json = @failureJson,
        capability_snapshot_id = @capabilitySnapshotId,
        capability_profile_id = @capabilityProfileId,
        capability_profile_hash = @capabilityProfileHash,
        capability_upgrade_suggestions_json = @capabilityUpgradeSuggestionsJson,
        specialist_candidate_suggestions_json = @specialistCandidateSuggestionsJson,
        reasoning_text = COALESCE(@reasoningText, reasoning_text),
        finished_at = @finishedAt
      WHERE turn_id = @turnId
    `);
    this.patchIfStatusStmt = db.prepare(`
      UPDATE chat_turn_traces
      SET
        parent_turn_id = @parentTurnId,
        branch_kind = @branchKind,
        source_turn_id = @sourceTurnId,
        assistant_message_id = @assistantMessageId,
        execution_plan_id = @executionPlanId,
        status = @status,
        model = @model,
        routing_json = @routingJson,
        retrieval_json = @retrievalJson,
        reflection_json = @reflectionJson,
        proactive_json = @proactiveJson,
        completion_json = @completionJson,
        durable_json = @durableJson,
        orchestration_json = @orchestrationJson,
        guidance_json = @guidanceJson,
        loop_guard_json = @loopGuardJson,
        pending_user_input_json = @pendingUserInputJson,
        citations_json = @citationsJson,
        failure_json = @failureJson,
        capability_snapshot_id = @capabilitySnapshotId,
        capability_profile_id = @capabilityProfileId,
        capability_profile_hash = @capabilityProfileHash,
        capability_upgrade_suggestions_json = @capabilityUpgradeSuggestionsJson,
        specialist_candidate_suggestions_json = @specialistCandidateSuggestionsJson,
        reasoning_text = COALESCE(@reasoningText, reasoning_text),
        finished_at = @finishedAt
      WHERE turn_id = @turnId AND status = @expectedStatus
    `);
    this.listLineageFromStmt = db.prepare(`
      WITH RECURSIVE lineage(turn_id, parent_turn_id, depth) AS (
        SELECT turn_id, parent_turn_id, 1
        FROM chat_turn_traces
        WHERE session_id = @sessionId AND turn_id = @startTurnId
        UNION ALL
        SELECT parent.turn_id, parent.parent_turn_id, lineage.depth + 1
        FROM lineage
        JOIN chat_turn_traces parent ON parent.turn_id = lineage.parent_turn_id
        WHERE parent.session_id = @sessionId AND lineage.depth < @limit
      ), first_visit AS (
        SELECT turn_id, MIN(depth) AS depth
        FROM lineage
        GROUP BY turn_id
      )
      SELECT trace.*
      FROM first_visit
      JOIN chat_turn_traces trace ON trace.turn_id = first_visit.turn_id
      ORDER BY first_visit.depth ASC
    `);
    this.listBySessionStmt = db.prepare(`
      SELECT * FROM chat_turn_traces
      WHERE session_id = @sessionId
      ORDER BY started_at DESC
      LIMIT @limit
    `);
    this.findByUserMessageIdStmt = db.prepare(`
      SELECT * FROM chat_turn_traces
      WHERE session_id = @sessionId AND user_message_id = @userMessageId
      ORDER BY started_at DESC
      LIMIT 1
    `);
    this.listCompletedSinceStmt = db.prepare(`
      SELECT * FROM chat_turn_traces
      WHERE status = 'completed' AND started_at > @sinceIso
        AND (started_at > @afterStartedAt OR (started_at = @afterStartedAt AND turn_id > @afterTurnId))
      ORDER BY started_at ASC, turn_id ASC
      LIMIT @limit
    `);
    const activeStatusPlaceholders = CHAT_TURN_ACTIVE_STATUSES.map(() => "?").join(", ");
    this.listActiveStmt = db.prepare(`
      SELECT * FROM chat_turn_traces
      WHERE status IN (${activeStatusPlaceholders})
      ORDER BY started_at ASC, turn_id ASC
      LIMIT ?
    `);
    this.listActivePageStmt = db.prepare(`
      SELECT * FROM chat_turn_traces
      WHERE status IN (${activeStatusPlaceholders})
        AND (started_at > ? OR (started_at = ? AND turn_id > ?))
      ORDER BY started_at ASC, turn_id ASC
      LIMIT ?
    `);
  }

  public get(turnId: string): ChatTurnTraceRecord {
    const row = toChatTurnTraceRow(this.getStmt.get(turnId));
    if (!row) {
      throw new NotFoundError({ entity: "Chat turn trace", id: turnId });
    }
    return mapRow(row);
  }

  /** Lock a trace before a transactionally fenced read-modify-write. */
  public getForUpdate(turnId: string): ChatTurnTraceRecord {
    const row = toChatTurnTraceRow(this.getForUpdateStmt.get(turnId));
    if (!row) {
      throw new NotFoundError({ entity: "Chat turn trace", id: turnId });
    }
    return mapRow(row);
  }

  public create(input: ChatTurnTraceCreateInput): ChatTurnTraceRecord {
    return this.db.transaction("immediate", () => {
      this.insertStmt.run({
        turnId: input.turnId,
        sessionId: input.sessionId,
        userMessageId: input.userMessageId,
        parentTurnId: input.parentTurnId ?? null,
        branchKind: input.branchKind ?? "append",
        sourceTurnId: input.sourceTurnId ?? null,
        assistantMessageId: input.assistantMessageId ?? null,
        executionPlanId: input.executionPlanId ?? null,
        status: input.status ?? "running",
        mode: input.mode,
        model: input.model ?? null,
        webMode: input.webMode,
        memoryMode: input.memoryMode,
        thinkingLevel: input.thinkingLevel,
        routingJson: serializeRoutingJson(input.routing ?? {}, input.effectiveToolAutonomy, {
          speedMode: input.speedMode,
          subagentPolicy: input.subagentPolicy,
          fullWebAccess: input.fullWebAccess,
        }),
        retrievalJson: input.retrieval ? JSON.stringify(input.retrieval) : null,
        reflectionJson: input.reflection ? JSON.stringify(input.reflection) : null,
        proactiveJson: input.proactive ? JSON.stringify(input.proactive) : null,
        completionJson: input.completion ? JSON.stringify(input.completion) : null,
        durableJson: input.durable ? JSON.stringify(input.durable) : null,
        orchestrationJson: input.orchestration ? JSON.stringify(input.orchestration) : null,
        guidanceJson: input.guidance ? JSON.stringify(input.guidance) : null,
        loopGuardJson: input.loopGuard ? JSON.stringify(input.loopGuard) : null,
        pendingUserInputJson: input.pendingUserInput ? JSON.stringify(input.pendingUserInput) : null,
        citationsJson: input.citations ? JSON.stringify(input.citations) : null,
        failureJson: input.failure ? JSON.stringify(input.failure) : null,
        capabilitySnapshotId: input.capabilitySnapshotId ?? null,
        capabilityProfileId: input.capabilityProfileId ?? null,
        capabilityProfileHash: input.capabilityProfileHash ?? null,
        capabilityUpgradeSuggestionsJson: input.capabilityUpgradeSuggestions
          ? JSON.stringify(input.capabilityUpgradeSuggestions)
          : null,
        specialistCandidateSuggestionsJson: input.specialistCandidateSuggestions
          ? JSON.stringify(input.specialistCandidateSuggestions)
          : null,
        startedAt: input.startedAt ?? new Date().toISOString(),
        finishedAt: input.finishedAt ?? null,
      });
      const trace = this.get(input.turnId);
      if (trace.sessionId !== input.sessionId || trace.userMessageId !== input.userMessageId) {
        throw new Error(
          `Chat turn trace ${input.turnId} already belongs to session ${trace.sessionId} and message ${trace.userMessageId}.`,
        );
      }
      return trace;
    });
  }

  public patch(turnId: string, input: ChatTurnTracePatchInput): ChatTurnTraceRecord {
    const current = this.get(turnId);
    this.patchStmt.run(this.buildPatchParams(turnId, input, current));
    return this.get(turnId);
  }

  public patchIfStatus(
    turnId: string,
    expectedStatuses: readonly ChatTurnTraceRecord["status"][],
    input: ChatTurnTracePatchInput,
  ): ChatTurnTraceRecord | undefined {
    return this.db.transaction("immediate", () => {
      const current = this.getForUpdate(turnId);
      if (!expectedStatuses.includes(current.status)) {
        return undefined;
      }
      const result = this.patchIfStatusStmt.run({
        ...this.buildPatchParams(turnId, input, current),
        expectedStatus: current.status,
      });
      return result.changes > 0 ? this.get(turnId) : undefined;
    });
  }

  private buildPatchParams(
    turnId: string,
    input: ChatTurnTracePatchInput,
    current: ChatTurnTraceRecord,
  ): Record<string, unknown> {
    const hasFailure = Object.prototype.hasOwnProperty.call(input, "failure");
    const hasPendingUserInput = Object.prototype.hasOwnProperty.call(input, "pendingUserInput");
    return {
      turnId,
      parentTurnId: input.parentTurnId !== undefined ? input.parentTurnId : (current.parentTurnId ?? null),
      branchKind: input.branchKind ?? current.branchKind,
      sourceTurnId: input.sourceTurnId !== undefined ? input.sourceTurnId : (current.sourceTurnId ?? null),
      assistantMessageId:
        input.assistantMessageId !== undefined ? input.assistantMessageId : (current.assistantMessageId ?? null),
      executionPlanId: input.executionPlanId !== undefined ? input.executionPlanId : (current.executionPlanId ?? null),
      status: input.status ?? current.status,
      model: input.model !== undefined ? input.model : (current.model ?? null),
      routingJson: serializeRoutingJson(
        input.routing ?? current.routing,
        input.effectiveToolAutonomy ?? current.effectiveToolAutonomy,
        {
          speedMode: current.speedMode,
          subagentPolicy: current.subagentPolicy,
          fullWebAccess: current.fullWebAccess,
        },
      ),
      retrievalJson: JSON.stringify(input.retrieval ?? current.retrieval ?? null),
      reflectionJson: JSON.stringify(input.reflection ?? current.reflection ?? null),
      proactiveJson: JSON.stringify(input.proactive ?? current.proactive ?? null),
      completionJson: JSON.stringify(input.completion ?? current.completion ?? null),
      durableJson: JSON.stringify(input.durable ?? current.durable ?? null),
      orchestrationJson: JSON.stringify(input.orchestration ?? current.orchestration ?? null),
      guidanceJson: JSON.stringify(input.guidance ?? current.guidance ?? null),
      loopGuardJson: JSON.stringify(input.loopGuard ?? current.loopGuard ?? null),
      pendingUserInputJson: JSON.stringify(
        hasPendingUserInput ? (input.pendingUserInput ?? null) : (current.pendingUserInput ?? null),
      ),
      citationsJson: JSON.stringify(input.citations ?? current.citations ?? []),
      failureJson: JSON.stringify(hasFailure ? (input.failure ?? null) : (current.failure ?? null)),
      capabilitySnapshotId: input.capabilitySnapshotId ?? current.capabilitySnapshotId ?? null,
      capabilityProfileId: input.capabilityProfileId ?? current.capabilityProfileId ?? null,
      capabilityProfileHash: input.capabilityProfileHash ?? current.capabilityProfileHash ?? null,
      capabilityUpgradeSuggestionsJson: JSON.stringify(
        input.capabilityUpgradeSuggestions ?? current.capabilityUpgradeSuggestions ?? [],
      ),
      specialistCandidateSuggestionsJson: JSON.stringify(
        input.specialistCandidateSuggestions ?? current.specialistCandidateSuggestions ?? [],
      ),
      reasoningText: input.reasoning ?? null,
      finishedAt: input.finishedAt !== undefined ? input.finishedAt : (current.finishedAt ?? null),
    };
  }

  /** Completed turn traces across all sessions, oldest first — used by background consolidation watermark scans. */
  public listCompletedTracePage(input: {
    workspaceId: string;
    after: { finishedAt: string; turnId: string };
    through: string;
    limit: number;
  }): ChatTurnTraceRecord[] {
    if (!input.workspaceId.trim()) throw new TypeError("A completed-trace page requires a workspace.");
    const rows = toChatTurnTraceRows(
      this.db
        .prepare(
          `
      SELECT t.* FROM chat_turn_traces t
      JOIN chat_session_meta m ON m.session_id = t.session_id
      WHERE m.workspace_id = @workspaceId AND m.lifecycle_status = 'active' AND m.origin = 'operator'
        AND t.status = 'completed' AND COALESCE(t.finished_at, t.started_at) <= @through
        AND (COALESCE(t.finished_at, t.started_at) > @finishedAt
          OR (COALESCE(t.finished_at, t.started_at) = @finishedAt AND t.turn_id > @turnId))
      ORDER BY COALESCE(t.finished_at, t.started_at) ASC, t.turn_id ASC LIMIT @limit
    `,
        )
        .all({
          workspaceId: input.workspaceId,
          ...input.after,
          through: input.through,
          limit: Math.max(1, Math.min(1000, Math.floor(input.limit))),
        }),
    );
    return rows.map(mapRow);
  }

  public listCompletedSince(
    sinceIso: string,
    limit = 200,
    after?: { startedAt: string; turnId: string },
  ): ChatTurnTraceRecord[] {
    const rows = toChatTurnTraceRows(
      this.listCompletedSinceStmt.all({
        sinceIso,
        afterStartedAt: after?.startedAt ?? sinceIso,
        afterTurnId: after?.turnId ?? "",
        limit: Math.max(1, Math.min(limit, 1000)),
      }),
    );
    return rows.map(mapRow);
  }

  /**
   * Traces still in a non-terminal status across all sessions, oldest first.
   * Used by the boot-time interruption reconciler: after a restart no in-process
   * turn can still be running, so every row here is either durable-owned or dead.
   */
  public listActive(limit = 500): ChatTurnTraceRecord[] {
    const rows = toChatTurnTraceRows(
      this.listActiveStmt.all(...CHAT_TURN_ACTIVE_STATUSES, Math.max(1, Math.min(limit, 1000))),
    );
    return rows.map(mapRow);
  }

  public listActivePage(
    input: {
      afterStartedAt?: string;
      afterTurnId?: string;
      limit?: number;
    } = {},
  ): ChatTurnTraceRecord[] {
    if (!input.afterStartedAt || !input.afterTurnId) {
      return this.listActive(input.limit);
    }
    const rows = toChatTurnTraceRows(
      this.listActivePageStmt.all(
        ...CHAT_TURN_ACTIVE_STATUSES,
        input.afterStartedAt,
        input.afterStartedAt,
        input.afterTurnId,
        Math.max(1, Math.min(input.limit ?? 500, 1000)),
      ),
    );
    return rows.map(mapRow);
  }

  public listBySession(sessionId: string, limit = 100): ChatTurnTraceRecord[] {
    const rows = toChatTurnTraceRows(
      this.listBySessionStmt.all({
        sessionId,
        limit: Math.max(1, Math.min(limit, 1000)),
      }),
    );
    return rows.map(mapRow);
  }

  /** The newest turn that answers a message; a message that was retried has several. */
  public findByUserMessageId(sessionId: string, userMessageId: string): ChatTurnTraceRecord | undefined {
    const row = toChatTurnTraceRow(this.findByUserMessageIdStmt.get({ sessionId, userMessageId }));
    return row && mapRow(row);
  }

  /** The memory modes of every turn a message belongs to. A message that was retried has several. */
  public listMemoryModesByMessage(sessionId: string, messageId: string): ChatTurnMemoryMode[] {
    return this.db
      .prepare(
        "SELECT memory_mode FROM chat_turn_traces WHERE session_id = ? AND (user_message_id = ? OR assistant_message_id = ?)",
      )
      .all<{ memory_mode: ChatTurnMemoryMode }>(sessionId, messageId, messageId)
      .map((row) => row.memory_mode);
  }

  /**
   * The messages memory may use from a session in which some turns may not teach anything, or undefined when every turn
   * may. A list of what is allowed also leaves out text that belongs to a turn under another ID, such as a steer.
   */
  public listMessageIdsForMemory(sessionId: string): string[] | undefined {
    const turns = this.db
      .prepare("SELECT user_message_id, assistant_message_id, memory_mode FROM chat_turn_traces WHERE session_id = ?")
      .all<{
        user_message_id: string;
        assistant_message_id: string | null;
        memory_mode: ChatTurnMemoryMode;
      }>(sessionId);
    const messageIds = (rows: typeof turns) =>
      rows.flatMap((row) => [row.user_message_id, row.assistant_message_id ?? []].flat());
    const keptOut = turns.filter((row) => !turnMaySaveMemory({ memoryMode: row.memory_mode }));
    if (keptOut.length === 0) return undefined;
    const never = new Set(messageIds(keptOut));
    return messageIds(turns.filter((row) => !keptOut.includes(row))).filter((messageId) => !never.has(messageId));
  }

  /** Returns the requested turn followed by its same-session ancestors, nearest first. */
  public listLineageFrom(sessionId: string, startTurnId: string, limit = 1_000): ChatTurnTraceRecord[] {
    const rows = this.listLineageFromStmt.all({ sessionId, startTurnId, limit: Math.max(1, Math.min(1_000, limit)) });
    return toChatTurnTraceRows(rows).map(mapRow);
  }

  public getByTurnIds(turnIds: Array<string | undefined>): Map<string, ChatTurnTraceRecord> {
    const uniqueTurnIds = [
      ...new Set(turnIds.map((item) => item?.trim()).filter((item): item is string => Boolean(item))),
    ];
    const byTurnId = new Map<string, ChatTurnTraceRecord>();
    if (uniqueTurnIds.length === 0) {
      return byTurnId;
    }

    for (let index = 0; index < uniqueTurnIds.length; index += 400) {
      const batch = uniqueTurnIds.slice(index, index + 400);
      const stmt = this.getGetByTurnIdsStmt(batch.length);
      const rows = toChatTurnTraceRows(stmt.all(...batch));
      for (const row of rows) {
        const record = mapRow(row);
        byTurnId.set(record.turnId, record);
      }
    }

    return byTurnId;
  }

  private getGetByTurnIdsStmt(size: number) {
    const cached = this.getByTurnIdsStmtCache.get(size);
    if (cached) {
      return cached;
    }
    const placeholders = new Array(size).fill("?").join(", ");
    const stmt = this.db.prepare(`
      SELECT *
      FROM chat_turn_traces
      WHERE turn_id IN (${placeholders})
    `);
    this.getByTurnIdsStmtCache.set(size, stmt);
    return stmt;
  }

  /**
   * The latest turn and the active-turn counts for many sessions at once, so a sessions list can show
   * each session's activity without one status read per row. Sessions without a turn are absent.
   */
  public summarizeBySessionIds(sessionIds: string[]): Map<string, ChatTurnActivitySummary> {
    const uniqueSessionIds = [...new Set(sessionIds.map((item) => item.trim()).filter(Boolean))];
    const summaries = new Map<string, ChatTurnActivitySummary>();
    for (let index = 0; index < uniqueSessionIds.length; index += 400) {
      const batch = uniqueSessionIds.slice(index, index + 400);
      const statements = this.getActivitySummaryStmts(batch.length);
      for (const row of statements.latest.all(...batch) as ActivityLatestRow[]) {
        summaries.set(row.session_id, {
          latest: {
            turnId: row.turn_id,
            status: row.status as ChatTurnTraceRecord["status"],
            startedAt: row.started_at,
            ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
          },
          counts: {},
        });
      }
      for (const row of statements.counts.all(...batch, ...CHAT_TURN_ACTIVE_STATUSES) as ActivityCountRow[]) {
        const summary = summaries.get(row.session_id);
        if (summary) summary.counts[row.status as ChatTurnActiveStatus] = Number(row.n);
      }
    }
    return summaries;
  }

  private getActivitySummaryStmts(size: number) {
    const cached = this.activitySummaryStmtCache.get(size);
    if (cached) return cached;
    const placeholders = new Array(size).fill("?").join(", ");
    const statusPlaceholders = CHAT_TURN_ACTIVE_STATUSES.map(() => "?").join(", ");
    const statements = {
      latest: this.db.prepare(`
        SELECT session_id, turn_id, status, started_at, finished_at FROM (
          SELECT session_id, turn_id, status, started_at, finished_at,
                 ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY started_at DESC, turn_id DESC) AS rn
          FROM chat_turn_traces
          WHERE session_id IN (${placeholders})
        ) ranked
        WHERE rn = 1
      `),
      counts: this.db.prepare(`
        SELECT session_id, status, COUNT(*) AS n
        FROM chat_turn_traces
        WHERE session_id IN (${placeholders}) AND status IN (${statusPlaceholders})
        GROUP BY session_id, status
      `),
    };
    this.activitySummaryStmtCache.set(size, statements);
    return statements;
  }

  public deleteByTurnIds(sessionId: string, turnIds: string[]): number {
    const uniqueTurnIds = [...new Set(turnIds.map((item) => item.trim()).filter(Boolean))];
    if (uniqueTurnIds.length === 0) {
      return 0;
    }

    let deleted = 0;
    for (let index = 0; index < uniqueTurnIds.length; index += 400) {
      const batch = uniqueTurnIds.slice(index, index + 400);
      const stmt = this.getDeleteByTurnIdsStmt(batch.length);
      const result = stmt.run(sessionId, ...batch);
      deleted += result.changes ?? 0;
    }
    return deleted;
  }

  public listSiblingsByParentTurnIds(
    sessionId: string,
    parentTurnIds: Array<string | undefined>,
  ): Map<string, ChatTurnTraceRecord[]> {
    const parentKeys = [...new Set(parentTurnIds.map(toParentKey))];
    const siblingsByParent = new Map<string, ChatTurnTraceRecord[]>();
    if (parentKeys.length === 0) {
      return siblingsByParent;
    }

    const rootRequested = parentKeys.includes(ROOT_PARENT_KEY);
    const concreteParentIds = parentKeys.filter((item) => item !== ROOT_PARENT_KEY);
    const rows: ChatTurnTraceRow[] = [];

    if (rootRequested) {
      rows.push(
        ...toChatTurnTraceRows(
          this.db
            .prepare(
              `
                SELECT *
                FROM chat_turn_traces
                WHERE session_id = ?
                  AND parent_turn_id IS NULL
                ORDER BY started_at ASC, turn_id ASC
              `,
            )
            .all(sessionId),
        ),
      );
    }

    for (let index = 0; index < concreteParentIds.length; index += 400) {
      const batch = concreteParentIds.slice(index, index + 400);
      const stmt = this.getListSiblingsByParentTurnIdsStmt(batch.length);
      rows.push(...toChatTurnTraceRows(stmt.all(sessionId, ...batch)));
    }

    for (const row of rows) {
      const record = mapRow(row);
      const key = toParentKey(record.parentTurnId);
      const current = siblingsByParent.get(key) ?? [];
      current.push(record);
      siblingsByParent.set(key, current);
    }

    for (const siblings of siblingsByParent.values()) {
      siblings.sort(compareTraceAscending);
    }

    return siblingsByParent;
  }

  private getListSiblingsByParentTurnIdsStmt(size: number) {
    const cached = this.listSiblingsByParentTurnIdsStmtCache.get(size);
    if (cached) {
      return cached;
    }
    const placeholders = new Array(size).fill("?").join(", ");
    const stmt = this.db.prepare(`
      SELECT *
      FROM chat_turn_traces
      WHERE session_id = ?
        AND parent_turn_id IN (${placeholders})
      ORDER BY parent_turn_id ASC, started_at ASC, turn_id ASC
    `);
    this.listSiblingsByParentTurnIdsStmtCache.set(size, stmt);
    return stmt;
  }

  private getDeleteByTurnIdsStmt(size: number) {
    const cached = this.deleteByTurnIdsStmtCache.get(size);
    if (cached) {
      return cached;
    }
    const placeholders = new Array(size).fill("?").join(", ");
    const stmt = this.db.prepare(`
      DELETE FROM chat_turn_traces
      WHERE session_id = ?
        AND turn_id IN (${placeholders})
    `);
    this.deleteByTurnIdsStmtCache.set(size, stmt);
    return stmt;
  }
}

const ROOT_PARENT_KEY = "__root__";

function toParentKey(parentTurnId: string | undefined): string {
  return parentTurnId ?? ROOT_PARENT_KEY;
}

function compareTraceAscending(left: ChatTurnTraceRecord, right: ChatTurnTraceRecord): number {
  const leftStarted = Date.parse(left.startedAt) || 0;
  const rightStarted = Date.parse(right.startedAt) || 0;
  if (leftStarted !== rightStarted) {
    return leftStarted - rightStarted;
  }
  return left.turnId.localeCompare(right.turnId);
}

function mapRow(row: ChatTurnTraceRow): ChatTurnTraceRecord {
  const { routing, effectiveToolAutonomy, speedMode, subagentPolicy, fullWebAccess } = parseRoutingJson(
    row.routing_json,
  );
  return {
    turnId: row.turn_id,
    sessionId: row.session_id,
    userMessageId: row.user_message_id,
    parentTurnId: row.parent_turn_id ?? undefined,
    branchKind: row.branch_kind,
    sourceTurnId: row.source_turn_id ?? undefined,
    assistantMessageId: row.assistant_message_id ?? undefined,
    executionPlanId: row.execution_plan_id ?? undefined,
    status: row.status,
    mode: row.mode,
    model: row.model ?? undefined,
    webMode: row.web_mode,
    memoryMode: row.memory_mode,
    thinkingLevel: row.thinking_level,
    speedMode,
    subagentPolicy,
    ...(fullWebAccess === undefined ? {} : { fullWebAccess }),
    effectiveToolAutonomy,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
    toolRuns: [],
    citations: parseArrayJson<ChatCitationRecord>(row.citations_json),
    failure: parseOptionalObjectJson<ChatTurnTraceRecord["failure"]>(row.failure_json),
    ...(row.reasoning_text ? { reasoning: row.reasoning_text } : {}),
    routing,
    retrieval: parseOptionalObjectJson<ChatTurnTraceRecord["retrieval"]>(row.retrieval_json),
    reflection: parseOptionalObjectJson<ChatTurnTraceRecord["reflection"]>(row.reflection_json),
    proactive: parseOptionalObjectJson<ChatTurnTraceRecord["proactive"]>(row.proactive_json),
    completion: parseOptionalObjectJson<ChatTurnTraceRecord["completion"]>(row.completion_json),
    durable: parseOptionalObjectJson<ChatTurnTraceRecord["durable"]>(row.durable_json),
    orchestration: parseOptionalObjectJson<ChatOrchestrationSummary>(row.orchestration_json),
    guidance: parseOptionalObjectJson<ChatTurnTraceRecord["guidance"]>(row.guidance_json),
    loopGuard: parseOptionalObjectJson<ChatTurnTraceRecord["loopGuard"]>(row.loop_guard_json),
    pendingUserInput: parseOptionalObjectJson<ChatUserInputPromptRecord>(row.pending_user_input_json),
    capabilitySnapshotId: row.capability_snapshot_id ?? undefined,
    capabilityProfileId: row.capability_profile_id ?? undefined,
    capabilityProfileHash: row.capability_profile_hash ?? undefined,
    capabilityUpgradeSuggestions: parseOptionalArrayJson<ChatCapabilityUpgradeSuggestion>(
      row.capability_upgrade_suggestions_json,
    ),
    specialistCandidateSuggestions: parseOptionalArrayJson<ChatSpecialistCandidateSuggestionRecord>(
      row.specialist_candidate_suggestions_json,
    ),
  };
}

type PersistedRoutingJson = ChatTurnTraceRecord["routing"] & {
  __effectiveToolAutonomy?: ChatTurnTraceRecord["effectiveToolAutonomy"];
  __speedMode?: ChatTurnTraceRecord["speedMode"];
  __subagentPolicy?: ChatTurnTraceRecord["subagentPolicy"];
  __fullWebAccess?: ChatTurnTraceRecord["fullWebAccess"];
};

function serializeRoutingJson(
  routing: ChatTurnTraceRecord["routing"],
  effectiveToolAutonomy?: ChatTurnTraceRecord["effectiveToolAutonomy"],
  operatorControls?: {
    speedMode?: ChatTurnTraceRecord["speedMode"];
    subagentPolicy?: ChatTurnTraceRecord["subagentPolicy"];
    fullWebAccess?: ChatTurnTraceRecord["fullWebAccess"];
  },
): string {
  return JSON.stringify({
    ...routing,
    ...(effectiveToolAutonomy ? { __effectiveToolAutonomy: effectiveToolAutonomy } : {}),
    ...(operatorControls?.speedMode ? { __speedMode: operatorControls.speedMode } : {}),
    ...(operatorControls?.subagentPolicy ? { __subagentPolicy: operatorControls.subagentPolicy } : {}),
    ...(operatorControls?.fullWebAccess === undefined ? {} : { __fullWebAccess: operatorControls.fullWebAccess }),
  } satisfies PersistedRoutingJson);
}

function parseRoutingJson(raw: string): {
  routing: ChatTurnTraceRecord["routing"];
  effectiveToolAutonomy?: ChatTurnTraceRecord["effectiveToolAutonomy"];
  speedMode?: ChatTurnTraceRecord["speedMode"];
  subagentPolicy?: ChatTurnTraceRecord["subagentPolicy"];
  fullWebAccess?: ChatTurnTraceRecord["fullWebAccess"];
} {
  const parsed = safeJsonParse<unknown>(raw, {});
  if (!isRecord(parsed)) {
    return { routing: {} };
  }
  const {
    __effectiveToolAutonomy: effectiveToolAutonomy,
    __speedMode: speedMode,
    __subagentPolicy: subagentPolicy,
    __fullWebAccess: fullWebAccess,
    ...routing
  } = parsed as PersistedRoutingJson;
  return {
    routing,
    effectiveToolAutonomy,
    speedMode,
    subagentPolicy,
    fullWebAccess,
  };
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseArrayJson<T>(raw: string | null): T[] {
  const parsed = safeJsonParse<unknown>(raw ?? "", []);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function parseOptionalArrayJson<T>(raw: string | null): T[] | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = safeJsonParse<unknown>(raw, undefined);
  return Array.isArray(parsed) ? (parsed as T[]) : undefined;
}

function parseOptionalObjectJson<T>(raw: string | null): T | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = safeJsonParse<unknown>(raw, undefined);
  return isRecord(parsed) ? (parsed as T) : undefined;
}

export function attachTurnTraceDetails(
  trace: ChatTurnTraceRecord,
  details: {
    toolRuns?: ChatTurnTraceRecord["toolRuns"];
    citations?: ChatCitationRecord[];
    executionPlan?: ChatExecutionPlanRecord;
    capabilityUpgradeSuggestions?: ChatCapabilityUpgradeSuggestion[];
  },
): ChatTurnTraceRecord {
  return {
    ...trace,
    toolRuns: details.toolRuns ?? trace.toolRuns,
    citations: details.citations ?? trace.citations,
    executionPlan: details.executionPlan ?? trace.executionPlan,
    capabilityUpgradeSuggestions: details.capabilityUpgradeSuggestions ?? trace.capabilityUpgradeSuggestions,
  };
}

type ChatTurnActiveStatus = (typeof CHAT_TURN_ACTIVE_STATUSES)[number];

export interface ChatTurnActivitySummary {
  latest: { turnId: string; status: ChatTurnTraceRecord["status"]; startedAt: string; finishedAt?: string };
  counts: Partial<Record<ChatTurnActiveStatus, number>>;
}

interface ActivityLatestRow {
  session_id: string;
  turn_id: string;
  status: string;
  started_at: string;
  finished_at: string | null;
}

interface ActivityCountRow {
  session_id: string;
  status: string;
  n: number | string;
}

function toChatTurnTraceRow(value: unknown): ChatTurnTraceRow | undefined {
  return isChatTurnTraceRow(value) ? value : undefined;
}

function toChatTurnTraceRows(value: unknown): ChatTurnTraceRow[] {
  return Array.isArray(value) ? value.filter(isChatTurnTraceRow) : [];
}

function isChatTurnTraceRow(value: unknown): value is ChatTurnTraceRow {
  return (
    isRecord(value) &&
    typeof value.turn_id === "string" &&
    typeof value.session_id === "string" &&
    typeof value.user_message_id === "string" &&
    (typeof value.parent_turn_id === "string" || value.parent_turn_id === null) &&
    typeof value.branch_kind === "string" &&
    (typeof value.source_turn_id === "string" || value.source_turn_id === null) &&
    (typeof value.assistant_message_id === "string" || value.assistant_message_id === null) &&
    (typeof value.execution_plan_id === "string" || value.execution_plan_id === null) &&
    typeof value.status === "string" &&
    typeof value.mode === "string" &&
    (typeof value.model === "string" || value.model === null) &&
    typeof value.web_mode === "string" &&
    typeof value.memory_mode === "string" &&
    typeof value.thinking_level === "string" &&
    typeof value.routing_json === "string" &&
    (typeof value.retrieval_json === "string" || value.retrieval_json === null) &&
    (typeof value.reflection_json === "string" || value.reflection_json === null) &&
    (typeof value.proactive_json === "string" || value.proactive_json === null) &&
    (typeof value.completion_json === "string" || value.completion_json === null) &&
    (typeof value.durable_json === "string" || value.durable_json === null) &&
    (typeof value.orchestration_json === "string" || value.orchestration_json === null) &&
    (typeof value.guidance_json === "string" || value.guidance_json === null) &&
    (typeof value.loop_guard_json === "string" || value.loop_guard_json === null) &&
    (typeof value.pending_user_input_json === "string" || value.pending_user_input_json === null) &&
    (typeof value.citations_json === "string" || value.citations_json === null) &&
    (typeof value.capability_upgrade_suggestions_json === "string" ||
      value.capability_upgrade_suggestions_json === null) &&
    (typeof value.specialist_candidate_suggestions_json === "string" ||
      value.specialist_candidate_suggestions_json === null) &&
    (typeof value.failure_json === "string" || value.failure_json === null) &&
    // Rows read through fixtures that predate the column carry no reasoning_text key at all.
    (value.reasoning_text === undefined || typeof value.reasoning_text === "string" || value.reasoning_text === null) &&
    (typeof value.capability_snapshot_id === "string" || value.capability_snapshot_id === null) &&
    (typeof value.capability_profile_id === "string" || value.capability_profile_id === null) &&
    (typeof value.capability_profile_hash === "string" || value.capability_profile_hash === null) &&
    typeof value.started_at === "string" &&
    (typeof value.finished_at === "string" || value.finished_at === null)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
