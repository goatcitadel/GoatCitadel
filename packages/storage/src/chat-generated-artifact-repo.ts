import type { DatabaseClient } from "./db.js";
import type {
  ChatGeneratedArtifactKind,
  ChatGeneratedArtifactMediaFilter,
  ChatGeneratedArtifactRecord,
  ChatGeneratedArtifactSourceSurface,
} from "@goatcitadel/contracts";
import { CANVAS_SESSION_WIDGET_LIMIT, NotFoundError, ValidationError } from "@goatcitadel/contracts";

interface ChatGeneratedArtifactRow {
  artifact_id: string;
  session_id: string;
  workspace_id: string | null;
  project_id: string | null;
  turn_id: string;
  title: string;
  kind: ChatGeneratedArtifactKind;
  content: string;
  language: string | null;
  source_surface: ChatGeneratedArtifactSourceSurface;
  version: number;
  supersedes_artifact_id: string | null;
  provider_id: string | null;
  model: string | null;
  source_block_index: number | null;
  content_hash: string | null;
  created_at: string;
  updated_at: string;
}

export class ChatGeneratedArtifactRepository {
  private readonly insertStmt;
  private readonly getStmt;
  private readonly versionBaseStmt;
  private readonly listBySessionStmt;
  private readonly listByTurnStmt;
  private readonly updateProjectForSessionStmt;

  public constructor(private readonly db: DatabaseClient) {
    this.insertStmt = db.prepare(`
      INSERT INTO chat_generated_artifacts (
        artifact_id,
        session_id,
        workspace_id,
        project_id,
        turn_id,
        title,
        kind,
        content,
        language,
        source_surface,
        version,
        supersedes_artifact_id,
        provider_id,
        model,
        source_block_index,
        content_hash,
        created_at,
        updated_at
      ) VALUES (
        @artifactId,
        @sessionId,
        @workspaceId,
        @projectId,
        @turnId,
        @title,
        @kind,
        @content,
        @language,
        @sourceSurface,
        @version,
        @supersedesArtifactId,
        @providerId,
        @model,
        @sourceBlockIndex,
        @contentHash,
        @createdAt,
        @updatedAt
      )
    `);
    this.getStmt = db.prepare(`
      SELECT *
      FROM chat_generated_artifacts
      WHERE artifact_id = ?
      LIMIT 1
    `);
    this.versionBaseStmt = db.prepare(`
      SELECT * FROM chat_generated_artifacts WHERE artifact_id = ? LIMIT 1${db.dialect === "postgres" ? " FOR UPDATE" : ""}
    `);
    this.listBySessionStmt = db.prepare(`
      SELECT *
      FROM chat_generated_artifacts
      WHERE session_id = @sessionId
      ORDER BY created_at DESC, version DESC, artifact_id DESC
      LIMIT @limit
    `);
    this.listByTurnStmt = db.prepare(`
      SELECT *
      FROM chat_generated_artifacts
      WHERE turn_id = @turnId
      ORDER BY version DESC, created_at DESC, artifact_id DESC
      LIMIT @limit
    `);
    this.updateProjectForSessionStmt = db.prepare(`
      UPDATE chat_generated_artifacts
      SET
        project_id = @projectId,
        updated_at = @updatedAt
      WHERE session_id = @sessionId
    `);
  }

  public create(input: ChatGeneratedArtifactRecord): ChatGeneratedArtifactRecord {
    return input.kind === "canvas" ? this.createCanvasWidget(input) : this.insert(input);
  }

  public createCanvasWidget(input: ChatGeneratedArtifactRecord): ChatGeneratedArtifactRecord {
    const artifactId = sanitizeRequired(input.artifactId, "artifactId");
    const sessionId = sanitizeRequired(input.sessionId, "sessionId");
    const workspaceId = sanitizeRequired(input.workspaceId ?? "", "workspaceId");
    if (input.kind !== "canvas" || !input.contentHash) {
      throw new ValidationError({ message: "A Canvas widget requires immutable content evidence." });
    }
    return this.db.transaction("immediate", () => {
      if (this.db.dialect === "postgres") {
        // Share the lifecycle owner's lock namespace so close and admission cannot race.
        this.db.prepare("SELECT pg_advisory_xact_lock(hashtextextended(@sessionId, 411))").get({ sessionId });
      }
      const active = this.db
        .prepare(
          `SELECT 1 FROM chat_session_meta
        WHERE session_id = @sessionId AND workspace_id = @workspaceId AND lifecycle_status = 'active'`,
        )
        .get({ sessionId, workspaceId });
      if (!active) throw new NotFoundError({ entity: "Canvas session", id: sessionId });
      const previous = toChatGeneratedArtifactRow(this.getStmt.get(artifactId));
      if (previous) {
        if (
          previous.kind !== "canvas" ||
          previous.session_id !== sessionId ||
          previous.workspace_id !== workspaceId ||
          previous.turn_id !== input.turnId ||
          previous.content_hash !== input.contentHash
        ) {
          throw new ValidationError({ message: "Canvas tool replay changed the widget identity or content." });
        }
        return mapRow(previous);
      }
      const count = this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM chat_generated_artifacts
        WHERE session_id = @sessionId AND kind = 'canvas'`,
        )
        .get<{ total: number | string | bigint }>({ sessionId });
      if (Number(count?.total) >= CANVAS_SESSION_WIDGET_LIMIT) {
        throw new ValidationError({ message: "Canvas is limited to 32 widgets per session." });
      }
      return this.insert({ ...input, artifactId, sessionId, workspaceId });
    });
  }

  public listCanvasWidgets(scope: { sessionId: string; workspaceId: string }): ChatGeneratedArtifactRecord[] {
    return toChatGeneratedArtifactRows(
      this.db
        .prepare(
          `SELECT * FROM chat_generated_artifacts
      WHERE session_id = @sessionId AND workspace_id = @workspaceId AND kind = 'canvas'
      ORDER BY created_at, artifact_id LIMIT 32`,
        )
        .all(scope),
    ).map(mapRow);
  }

  public setCanvasWidgetPin(
    artifactId: string,
    scope: { sessionId: string; workspaceId: string },
    pinned: boolean,
  ): void {
    this.db.transaction("immediate", () => {
      const row = this.lockForVersion(artifactId);
      if (row.kind !== "canvas" || row.sessionId !== scope.sessionId || row.workspaceId !== scope.workspaceId) {
        throw new NotFoundError({ entity: "Canvas widget", id: artifactId });
      }
      const envelope = JSON.parse(row.content) as { source: string; pinned: boolean };
      this.db
        .prepare("UPDATE chat_generated_artifacts SET content = ? WHERE artifact_id = ?")
        .run(JSON.stringify({ ...envelope, pinned }), artifactId);
    });
  }

  private insert(input: ChatGeneratedArtifactRecord): ChatGeneratedArtifactRecord {
    this.insertStmt.run({
      artifactId: sanitizeRequired(input.artifactId, "artifactId"),
      sessionId: sanitizeRequired(input.sessionId, "sessionId"),
      workspaceId: sanitizeOptional(input.workspaceId),
      projectId: sanitizeOptional(input.projectId),
      turnId: sanitizeRequired(input.turnId, "turnId"),
      title: sanitizeRequired(input.title, "title"),
      kind: input.kind,
      content: input.content,
      language: sanitizeOptional(input.language),
      sourceSurface: input.sourceSurface,
      version: Math.max(1, Math.floor(input.version)),
      supersedesArtifactId: sanitizeOptional(input.supersedesArtifactId),
      providerId: sanitizeOptional(input.providerId),
      model: sanitizeOptional(input.model),
      sourceBlockIndex: input.sourceBlockIndex !== undefined ? Math.max(0, Math.floor(input.sourceBlockIndex)) : null,
      contentHash: sanitizeOptional(input.contentHash),
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    });
    return this.get(input.artifactId);
  }

  public get(artifactId: string): ChatGeneratedArtifactRecord {
    const row = toChatGeneratedArtifactRow(this.getStmt.get(artifactId));
    if (!row) {
      throw new NotFoundError({ entity: "Generated artifact", id: artifactId });
    }
    return mapRow(row);
  }

  /** Caller holds an immediate owner transaction through successor validation and creation. */
  public lockForVersion(artifactId: string): ChatGeneratedArtifactRecord {
    const row = toChatGeneratedArtifactRow(this.versionBaseStmt.get(artifactId));
    if (!row) throw new NotFoundError({ entity: "Generated artifact", id: artifactId });
    return mapRow(row);
  }

  /**
   * Loads an artifact only when its canonical workspace/session provenance is
   * already inside the caller's effective context boundary. Keeping the
   * predicates in SQL prevents foreign artifact content from being returned to
   * the gateway merely so it can reject the record afterward.
   */
  public getForContext(
    artifactId: string,
    scope: { workspaceId: string; sessionId?: string },
  ): ChatGeneratedArtifactRecord {
    const clauses = ["artifact_id = @artifactId", "COALESCE(workspace_id, 'default') = @workspaceId"];
    if (scope.sessionId !== undefined) {
      clauses.push("session_id = @sessionId");
    }
    const row = toChatGeneratedArtifactRow(
      this.db
        .prepare(
          `
          SELECT *
          FROM chat_generated_artifacts
          WHERE ${clauses.join(" AND ")}
          LIMIT 1
        `,
        )
        .get({
          artifactId: sanitizeRequired(artifactId, "artifactId"),
          workspaceId: sanitizeRequired(scope.workspaceId, "workspaceId"),
          ...(scope.sessionId !== undefined ? { sessionId: sanitizeRequired(scope.sessionId, "sessionId") } : {}),
        }),
    );
    if (!row) {
      throw new NotFoundError({ entity: "Generated artifact", id: artifactId });
    }
    return mapRow(row);
  }

  public listBySession(sessionId: string, limit = 200): ChatGeneratedArtifactRecord[] {
    const rows = toChatGeneratedArtifactRows(
      this.listBySessionStmt.all({
        sessionId: sanitizeRequired(sessionId, "sessionId"),
        limit: clampLimit(limit),
      }),
    );
    return rows.map(mapRow);
  }

  public listByTurn(turnId: string, limit = 100): ChatGeneratedArtifactRecord[] {
    const rows = toChatGeneratedArtifactRows(
      this.listByTurnStmt.all({
        turnId: sanitizeRequired(turnId, "turnId"),
        limit: clampLimit(limit),
      }),
    );
    return rows.map(mapRow);
  }

  public findDirectSuccessor(artifactId: string): ChatGeneratedArtifactRecord | undefined {
    const row = toChatGeneratedArtifactRow(
      this.db
        .prepare(
          `
        SELECT * FROM chat_generated_artifacts
        WHERE supersedes_artifact_id = ?
        ORDER BY version DESC, created_at DESC, artifact_id DESC
        LIMIT 1
      `,
        )
        .get(sanitizeRequired(artifactId, "artifactId")),
    );
    return row ? mapRow(row) : undefined;
  }

  public updateProjectForSession(sessionId: string, projectId?: string, updatedAt = new Date().toISOString()): number {
    const result = this.updateProjectForSessionStmt.run({
      sessionId: sanitizeRequired(sessionId, "sessionId"),
      projectId: sanitizeOptional(projectId),
      updatedAt,
    });
    return result.changes;
  }

  public listBySessionIds(sessionIds: string[]): Map<string, ChatGeneratedArtifactRecord[]> {
    if (sessionIds.length === 0) {
      return new Map();
    }
    const placeholders = sessionIds.map(() => "?").join(", ");
    const rows = toChatGeneratedArtifactRows(
      this.db
        .prepare(
          `
        SELECT *
        FROM chat_generated_artifacts
        WHERE session_id IN (${placeholders})
        ORDER BY created_at DESC, version DESC, artifact_id DESC
      `,
        )
        .all(...sessionIds),
    );
    const bySession = new Map<string, ChatGeneratedArtifactRecord[]>();
    for (const row of rows.map(mapRow)) {
      const items = bySession.get(row.sessionId) ?? [];
      items.push(row);
      bySession.set(row.sessionId, items);
    }
    return bySession;
  }

  public listByTurnIds(turnIds: string[]): Map<string, ChatGeneratedArtifactRecord[]> {
    if (turnIds.length === 0) {
      return new Map();
    }
    const placeholders = turnIds.map(() => "?").join(", ");
    const rows = toChatGeneratedArtifactRows(
      this.db
        .prepare(
          `
        SELECT *
        FROM chat_generated_artifacts
        WHERE turn_id IN (${placeholders})
        ORDER BY version DESC, created_at DESC, artifact_id DESC
      `,
        )
        .all(...turnIds),
    );
    const byTurn = new Map<string, ChatGeneratedArtifactRecord[]>();
    for (const row of rows.map(mapRow)) {
      const items = byTurn.get(row.turnId) ?? [];
      items.push(row);
      byTurn.set(row.turnId, items);
    }
    return byTurn;
  }

  public listVisible(
    input: {
      sessionId?: string;
      workspaceId?: string;
      projectId?: string;
      sourceSurface?: ChatGeneratedArtifactSourceSurface;
      kind?: ChatGeneratedArtifactKind;
      mediaType?: ChatGeneratedArtifactMediaFilter;
      limit?: number;
    } = {},
  ): ChatGeneratedArtifactRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (input.sessionId?.trim()) {
      clauses.push("session_id = ?");
      params.push(input.sessionId.trim());
    }
    if (input.workspaceId?.trim()) {
      clauses.push("workspace_id = ?");
      params.push(input.workspaceId.trim());
    }
    if (input.projectId?.trim()) {
      clauses.push("project_id = ?");
      params.push(input.projectId.trim());
    }
    if (input.sourceSurface) {
      clauses.push("source_surface = ?");
      params.push(input.sourceSurface);
    }
    if (input.kind) {
      clauses.push("kind = ?");
      params.push(input.kind);
    }
    if (input.mediaType === "media") clauses.push("kind IN ('image', 'video')");
    if (input.mediaType === "other") clauses.push("kind NOT IN ('image', 'video')");
    if (input.mediaType === "image" || input.mediaType === "video") {
      clauses.push("kind = ?");
      params.push(input.mediaType);
    }
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = toChatGeneratedArtifactRows(
      this.db
        .prepare(
          `
        SELECT *
        FROM chat_generated_artifacts
        ${whereClause}
        ORDER BY created_at DESC, version DESC, artifact_id DESC
        LIMIT ?
      `,
        )
        .all(...params, clampLimit(input.limit ?? 500)),
    );
    return rows.map(mapRow);
  }
}

function clampLimit(value: number): number {
  return Math.max(1, Math.min(5_000, Math.floor(value)));
}

function sanitizeRequired(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ValidationError({ code: "FIELD_REQUIRED", field });
  }
  return trimmed;
}

function sanitizeOptional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isChatGeneratedArtifactRow(value: unknown): value is ChatGeneratedArtifactRow {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.artifact_id === "string" &&
    typeof value.session_id === "string" &&
    (typeof value.workspace_id === "string" || value.workspace_id === null) &&
    (typeof value.project_id === "string" || value.project_id === null) &&
    typeof value.turn_id === "string" &&
    typeof value.title === "string" &&
    typeof value.kind === "string" &&
    typeof value.content === "string" &&
    (typeof value.language === "string" || value.language === null) &&
    typeof value.source_surface === "string" &&
    typeof value.version === "number" &&
    (typeof value.supersedes_artifact_id === "string" || value.supersedes_artifact_id === null) &&
    (typeof value.provider_id === "string" || value.provider_id === null) &&
    (typeof value.model === "string" || value.model === null) &&
    (typeof value.source_block_index === "number" || value.source_block_index === null) &&
    (typeof value.content_hash === "string" || value.content_hash === null) &&
    typeof value.created_at === "string" &&
    typeof value.updated_at === "string"
  );
}

function toChatGeneratedArtifactRow(value: unknown): ChatGeneratedArtifactRow | undefined {
  return isChatGeneratedArtifactRow(value) ? value : undefined;
}

function toChatGeneratedArtifactRows(value: unknown): ChatGeneratedArtifactRow[] {
  return Array.isArray(value) ? value.filter(isChatGeneratedArtifactRow) : [];
}

function mapRow(row: ChatGeneratedArtifactRow): ChatGeneratedArtifactRecord {
  return {
    artifactId: row.artifact_id,
    sessionId: row.session_id,
    workspaceId: row.workspace_id ?? undefined,
    projectId: row.project_id ?? undefined,
    turnId: row.turn_id,
    title: row.title,
    kind: row.kind,
    content: row.content,
    language: row.language ?? undefined,
    sourceSurface: row.source_surface,
    version: row.version,
    supersedesArtifactId: row.supersedes_artifact_id ?? undefined,
    providerId: row.provider_id ?? undefined,
    model: row.model ?? undefined,
    sourceBlockIndex: row.source_block_index ?? undefined,
    contentHash: row.content_hash ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
