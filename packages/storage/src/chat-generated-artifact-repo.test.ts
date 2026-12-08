import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChatGeneratedArtifactRecord } from "@goatcitadel/contracts";
import type { DatabaseClient, DbStatement } from "./db.js";
import { ChatGeneratedArtifactRepository } from "./chat-generated-artifact-repo.js";
import { ChatSessionLifecycleRepository } from "./chat-session-lifecycle-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();
type FakeStatementOverrides = {
  run?: (...params: unknown[]) => { changes: number };
  get?: (...params: unknown[]) => unknown;
  all?: (...params: unknown[]) => unknown;
};

afterEach(() => tempDbs.cleanup());

function createRepo(): ChatGeneratedArtifactRepository {
  const dbPath = tempDbs.path("goatcitadel-generated-artifacts");
  return new ChatGeneratedArtifactRepository(tempDbs.open({ dbPath }));
}

function artifact(overrides: Partial<ChatGeneratedArtifactRecord> = {}): ChatGeneratedArtifactRecord {
  return {
    artifactId: "artifact-1",
    sessionId: "session-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    turnId: "turn-1",
    title: "Runbook",
    kind: "markdown",
    content: "# Runbook",
    language: "md",
    sourceSurface: "chat",
    version: 1,
    providerId: "openai",
    model: "gpt-5.4",
    sourceBlockIndex: 2,
    contentHash: "hash-1",
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
    ...overrides,
  };
}

describe("ChatGeneratedArtifactRepository", () => {
  it("admits at most 32 Canvas widgets and returns the original on replay", () => {
    const db = tempDbs.open({ dbPath: tempDbs.path("canvas-artifact-cap") });
    new ChatSessionLifecycleRepository(db).initialize({
      sessionId: "session-1",
      workspaceId: "workspace-1",
      actorId: "operator",
      idempotencyKey: "canvas-test-init",
      correlationId: "canvas-test",
      metadataTimestamp: "2026-07-15T00:00:00.000Z",
    });
    const repo = new ChatGeneratedArtifactRepository(db);
    const first = artifact({
      kind: "canvas",
      artifactId: "widget-1",
      content: JSON.stringify({ source: "immutable widget", pinned: false }),
    });
    for (let i = 1; i <= 32; i++) {
      assert.equal(repo.createCanvasWidget({ ...first, artifactId: `widget-${i}` }).artifactId, `widget-${i}`);
    }
    const scope = { sessionId: first.sessionId, workspaceId: "workspace-1" };
    repo.setCanvasWidgetPin(first.artifactId, scope, true);
    const replay = repo.createCanvasWidget(first);
    assert.equal(replay.artifactId, first.artifactId);
    assert.equal(replay.contentHash, first.contentHash);
    assert.deepEqual(JSON.parse(replay.content), { source: "immutable widget", pinned: true });
    assert.equal(repo.listCanvasWidgets(scope).length, 32);
    assert.throws(() => repo.createCanvasWidget({ ...first, contentHash: "different" }), /replay/i);
    assert.throws(() => repo.createCanvasWidget({ ...first, artifactId: "widget-33" }), /32 widgets/i);
    assert.throws(() => repo.createCanvasWidget({ ...first, workspaceId: "another" }), /not found/i);
  });

  it("filters media by kind and scope before limiting the directory window", () => {
    const repo = createRepo();
    repo.create(artifact({ artifactId: "image", kind: "image" }));
    repo.create(artifact({ artifactId: "video", kind: "video", sessionId: "session-2" }));
    repo.create(artifact({ artifactId: "foreign", kind: "video", workspaceId: "workspace-2" }));
    repo.create(artifact({ artifactId: "newer-text", createdAt: "2026-04-23T00:00:00.000Z" }));
    assert.deepEqual(
      repo.listVisible({ workspaceId: "workspace-1", mediaType: "media", limit: 1 }).map((item) => item.artifactId),
      ["video"],
    );
    assert.deepEqual(
      repo.listVisible({ workspaceId: "workspace-1", mediaType: "image" }).map((item) => item.artifactId),
      ["image"],
    );
    assert.deepEqual(
      repo.listVisible({ workspaceId: "workspace-1", mediaType: "other" }).map((item) => item.artifactId),
      ["newer-text"],
    );
    assert.deepEqual(repo.listVisible({ sessionId: "session-1", workspaceId: "workspace-1", mediaType: "video" }), []);
  });

  it("creates, trims, clamps, lists, batches, and filters generated artifacts", () => {
    const repo = createRepo();
    const first = repo.create(
      artifact({
        version: 0,
        workspaceId: "   ",
        projectId: "   ",
        language: "   ",
        providerId: "   ",
        model: "   ",
        sourceBlockIndex: -5,
        contentHash: "   ",
      }),
    );
    const second = repo.create(
      artifact({
        artifactId: "artifact-2",
        workspaceId: " workspace-1 ",
        projectId: " project-1 ",
        turnId: "turn-1",
        title: "HTML preview",
        kind: "html",
        content: "<main>Preview</main>",
        language: " html ",
        sourceSurface: "cowork",
        version: 2.8,
        supersedesArtifactId: " artifact-1 ",
        providerId: " anthropic ",
        model: " claude-sonnet-4.5 ",
        sourceBlockIndex: 4.7,
        contentHash: " hash-2 ",
        createdAt: "2026-04-22T00:01:00.000Z",
        updatedAt: "2026-04-22T00:01:00.000Z",
      }),
    );

    assert.equal(first.version, 1);
    assert.equal(first.workspaceId, undefined);
    assert.equal(first.projectId, undefined);
    assert.equal(first.language, undefined);
    assert.equal(first.providerId, undefined);
    assert.equal(first.model, undefined);
    assert.equal(first.sourceBlockIndex, 0);
    assert.equal(first.contentHash, undefined);
    assert.equal(second.version, 2);
    assert.equal(second.workspaceId, "workspace-1");
    assert.equal(second.projectId, "project-1");
    assert.equal(second.supersedesArtifactId, "artifact-1");
    assert.equal(second.sourceBlockIndex, 4);
    assert.equal(repo.get("artifact-2").model, "claude-sonnet-4.5");
    assert.equal(repo.lockForVersion("artifact-2").model, "claude-sonnet-4.5");
    assert.equal(
      repo.getForContext("artifact-2", { workspaceId: "workspace-1", sessionId: "session-1" }).artifactId,
      "artifact-2",
    );
    assert.throws(
      () => repo.getForContext("artifact-2", { workspaceId: "workspace-1", sessionId: "foreign-session" }),
      /Generated artifact artifact-2 not found/,
    );
    assert.throws(
      () => repo.getForContext("artifact-2", { workspaceId: "foreign-workspace" }),
      /Generated artifact artifact-2 not found/,
    );

    assert.deepEqual(
      repo.listBySession("session-1").map((item) => item.artifactId),
      ["artifact-2", "artifact-1"],
    );
    assert.deepEqual(
      repo.listBySession("session-1", 0).map((item) => item.artifactId),
      ["artifact-2"],
    );
    assert.deepEqual(
      repo.listByTurn("turn-1").map((item) => item.artifactId),
      ["artifact-2", "artifact-1"],
    );
    assert.deepEqual(repo.listBySessionIds([]), new Map());
    assert.deepEqual(repo.listByTurnIds([]), new Map());
    assert.deepEqual(
      repo
        .listBySessionIds(["session-1"])
        .get("session-1")
        ?.map((item) => item.artifactId),
      ["artifact-2", "artifact-1"],
    );
    assert.deepEqual(
      repo
        .listByTurnIds(["turn-1"])
        .get("turn-1")
        ?.map((item) => item.artifactId),
      ["artifact-2", "artifact-1"],
    );
    assert.deepEqual(
      repo
        .listVisible({ workspaceId: " workspace-1 ", sourceSurface: "cowork", kind: "html", limit: 0 })
        .map((item) => item.artifactId),
      ["artifact-2"],
    );
    assert.deepEqual(
      repo
        .listVisible({ workspaceId: "workspace-1", projectId: " project-1 ", sourceSurface: "cowork", limit: 10 })
        .map((item) => item.artifactId),
      ["artifact-2"],
    );
    assert.deepEqual(
      repo.listVisible().map((item) => item.artifactId),
      ["artifact-2", "artifact-1"],
    );

    assert.equal(repo.updateProjectForSession("session-1", " project-2 ", "2026-04-22T00:02:00.000Z"), 2);
    assert.deepEqual(
      repo.listVisible({ projectId: "project-2" }).map((item) => item.artifactId),
      ["artifact-2", "artifact-1"],
    );
    assert.equal(repo.get("artifact-1").updatedAt, "2026-04-22T00:02:00.000Z");

    assert.equal(repo.updateProjectForSession("session-1", undefined, "2026-04-22T00:03:00.000Z"), 2);
    assert.equal(repo.get("artifact-2").projectId, undefined);
  });

  it("rejects missing required fields and missing artifacts", () => {
    const repo = createRepo();
    assert.throws(() => repo.get("missing-artifact"), /Generated artifact missing-artifact not found/);
    assert.throws(() => repo.lockForVersion("missing-artifact"), /Generated artifact missing-artifact not found/);
    assert.throws(
      () => repo.getForContext("missing-artifact", { workspaceId: "workspace-1", sessionId: "session-1" }),
      /Generated artifact missing-artifact not found/,
    );
    assert.throws(() => repo.create(artifact({ artifactId: "   " })), /artifactId is required/);
    assert.throws(() => repo.create(artifact({ sessionId: "   " })), /sessionId is required/);
    assert.throws(() => repo.create(artifact({ turnId: "   " })), /turnId is required/);
    assert.throws(() => repo.create(artifact({ title: "   " })), /title is required/);
    assert.throws(() => repo.updateProjectForSession("   ", "project-1"), /sessionId is required/);
  });

  it("filters malformed persisted rows from direct and dynamic queries", () => {
    const row = {
      artifact_id: "artifact-valid",
      session_id: "session-1",
      workspace_id: null,
      project_id: null,
      turn_id: "turn-1",
      title: "Valid",
      kind: "text",
      content: "hello",
      language: null,
      source_surface: "code",
      version: 1,
      supersedes_artifact_id: null,
      provider_id: null,
      model: null,
      source_block_index: null,
      content_hash: null,
      created_at: "2026-04-22T00:00:00.000Z",
      updated_at: "2026-04-22T00:00:00.000Z",
    };
    const repo = new ChatGeneratedArtifactRepository(
      fakeDatabase((sql) => {
        const query = sql.replace(/\s+/gu, " ").trim();
        if (!query.startsWith("SELECT ")) return fakeStatement();
        if (query.includes("WHERE artifact_id = ?")) {
          return fakeStatement({ get: (id) => (id === "malformed-base" ? { ...row, artifact_id: 42 } : null) });
        }
        if (query.includes("WHERE session_id = @sessionId")) {
          return fakeStatement({ all: () => [null, { ...row, artifact_id: 42 }, row] });
        }
        if (query.includes("WHERE turn_id = @turnId")) return fakeStatement({ all: () => "not-an-array" });
        if (
          query.includes("WHERE session_id IN (") ||
          query.includes("WHERE turn_id IN (") ||
          query.includes("WHERE source_surface = ?")
        ) {
          return fakeStatement({ all: () => [row] });
        }
        assert.fail(`Unexpected generated-artifact fixture query: ${query}`);
      }),
    );

    assert.throws(() => repo.get("artifact-valid"), /Generated artifact artifact-valid not found/);
    assert.throws(() => repo.lockForVersion("artifact-valid"), /Generated artifact artifact-valid not found/);
    assert.throws(() => repo.lockForVersion("malformed-base"), /Generated artifact malformed-base not found/);
    assert.deepEqual(
      repo.listBySession("session-1").map((item) => item.artifactId),
      ["artifact-valid"],
    );
    assert.deepEqual(repo.listByTurn("turn-1"), []);
    assert.deepEqual(
      repo
        .listBySessionIds(["session-1"])
        .get("session-1")
        ?.map((item) => item.artifactId),
      ["artifact-valid"],
    );
    assert.deepEqual(
      repo
        .listByTurnIds(["turn-1"])
        .get("turn-1")
        ?.map((item) => item.artifactId),
      ["artifact-valid"],
    );
    assert.deepEqual(
      repo.listVisible({ sourceSurface: "code" }).map((item) => item.artifactId),
      ["artifact-valid"],
    );
  });
});

function fakeDatabase(prepare: (sql: string) => DbStatement): DatabaseClient {
  return {
    dialect: "sqlite",
    prepare,
    exec: () => undefined,
    close: () => undefined,
    transaction: (_mode, callback) => callback(),
  };
}

function fakeStatement(overrides: FakeStatementOverrides = {}): DbStatement {
  return {
    run: overrides.run ?? (() => ({ changes: 1 })),
    get: <T = unknown>(...params: unknown[]) => (overrides.get?.(...params) as T | undefined) ?? undefined,
    all: <T = unknown>(...params: unknown[]) => (overrides.all?.(...params) ?? []) as T[],
  };
}
