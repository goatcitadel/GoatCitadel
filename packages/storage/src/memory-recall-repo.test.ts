import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, it } from "node:test";
import { MemoryRecallRepository } from "./memory-recall-repo.js";
import { SessionRepository } from "./session-repo.js";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";
import { KnowledgeRepository } from "./knowledge-repo.js";
import { MemoryLearningRepository } from "./memory-learning-repo.js";

const files = new TempSqliteFiles();
afterEach(() => files.cleanup());
const now = "2026-11-18T00:00:00.000Z";

it("searches old facts among 10,000 entries before applying candidate limits and rechecks live eligibility", (t) => {
  const db = files.open({ dbPath: files.path("recall-corpus") });
  const sessions = new SessionRepository(db);
  for (const kind of ["dm", "group", "thread"] as const) {
    sessions.upsert({ sessionId: kind, sessionKey: kind, kind, channel: "web", account: "operator", timestamp: now });
    const meta = new ChatSessionMetaRepository(db);
    meta.ensure(kind, now, "default");
    meta.patch(kind, { origin: "operator" });
  }
  const insert = db.prepare(`INSERT INTO memory_items
    (item_id, namespace, title, content, metadata_json, pinned, status, created_at, updated_at, workspace_id)
    VALUES (?, 'notes', ?, ?, '{}', 0, 'active', ?, ?, ?)`);
  db.transaction("immediate", () => {
    for (let i = 0; i < 10_000; i++)
      insert.run(
        `m${i}`,
        `Entry ${i}`,
        i === 37 ? "The kestrel deployment uses port 45433." : `Unrelated shopping entry ${i}`,
        now,
        now,
        "default",
      );
    insert.run("foreign", "Foreign", "kestrel secret foreign deployment", now, now, "foreign");
  });
  const repo = new MemoryRecallRepository(db);
  const request = { workspaceId: "default", sessionId: "dm", query: "kestrel deployment", limit: 40 };
  const result = repo.searchEligibleCorpus(request);
  db.prepare("UPDATE memory_items SET updated_at = ? WHERE item_id = ?").run("2026-11-19T00:00:00.000Z", "m37");
  assert.equal(repo.searchEligibleCorpus({ ...request, query: "?", limit: 1 }).hits[0]?.sourceRef, "m37");
  assert.equal(result.hits[0]?.sourceRef, "m37");
  assert.ok(result.hits.every((hit) => hit.sourceRef !== "foreign"));
  assert.equal(result.hits[0]?.sourceHash.length, 64);
  assert.ok(result.hits[0]!.snippet.includes("45433"));
  assert.equal(result.coverage.lexicalStatus, "ready");
  const timings = Array.from({ length: 20 }, () => {
    const started = performance.now();
    assert.equal(repo.searchEligibleCorpus(request).hits[0]?.sourceRef, "m37");
    return performance.now() - started;
  }).sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ corpusEntries: 10_000, queries: 20, p50Ms: timings[10], p95Ms: timings[18] }));
  assert.deepEqual(repo.searchEligibleCorpus({ ...request, query: "nonexistentnebula" }).hits, []);
  for (const sessionId of ["group", "thread", "missing"])
    assert.deepEqual(repo.searchEligibleCorpus({ ...request, sessionId }).hits, []);
  assert.deepEqual(repo.searchEligibleCorpus({ ...request, workspaceId: "foreign" }).hits, []);
  db.prepare("UPDATE memory_items SET status = 'forgotten' WHERE item_id = 'm37'").run();
  assert.deepEqual(repo.searchEligibleCorpus(request).hits, []);
  const prepare = t.mock.method(db, "prepare");
  const eligible = repo.getEligibleSources({
    workspaceId: "default",
    sessionId: "dm",
    sources: ["m9", "m37", "m3", "foreign", "m9"].map((sourceRef) => ({ sourceType: "memory_item", sourceRef })),
  });
  assert.deepEqual(
    eligible.map((hit) => hit.sourceRef),
    ["m9", "m3", "m9"],
  );
  assert.equal(prepare.mock.callCount(), 2);
  assert.equal(repo.listEligibleMemoryItemSources({ workspaceId: "default", sessionId: "dm", limit: 1.5 }).length, 1);
});

it("centres the snippet on the exact word before another word that only looks like a form of it", () => {
  const db = files.open({ dbPath: files.path("recall-snippet") });
  new SessionRepository(db).upsert({
    sessionId: "dm",
    sessionKey: "dm",
    kind: "dm",
    channel: "web",
    account: "operator",
    timestamp: now,
  });
  const meta = new ChatSessionMetaRepository(db);
  meta.ensure("dm", now, "default");
  meta.patch("dm", { origin: "operator" });
  const insert = db.prepare(`INSERT INTO memory_items
    (item_id, namespace, title, content, metadata_json, pinned, status, created_at, updated_at, workspace_id)
    VALUES (?, 'notes', 'Note', ?, '{}', 0, 'active', ?, ?, 'default')`);
  insert.run("ports", `${"Porter carried luggage. ".repeat(200)}Open ports 45433.`, now, now);
  insert.run("run", `${"Nothing of note here. ".repeat(200)}A long run by the river.`, now, now);
  insert.run("joined", `${"Nothing of note here. ".repeat(200)}open_gates 7001.`, now, now);
  insert.run("connected", `${"Nothing of note here. ".repeat(200)}We connected to host 9.`, now, now);
  insert.run("accent", `${"Nothing of note here. ".repeat(200)}Met at the café downtown.`, now, now);
  insert.run("marks", `hộp ${"Nothing of note here. ".repeat(200)}Take a hop by the pier.`, now, now);
  const repo = new MemoryRecallRepository(db);
  const snippet = (query: string, ref: string) =>
    repo
      .searchEligibleCorpus({ workspaceId: "default", sessionId: "dm", query, limit: 5 })
      .hits.find((hit) => hit.sourceRef === ref)?.snippet;
  assert.match(snippet("ports", "ports") ?? "", /45433/u);
  assert.match(snippet("running", "run") ?? "", /long run by the river/u);
  assert.match(snippet("gates", "joined") ?? "", /7001/u);
  assert.match(snippet("open_gates", "joined") ?? "", /7001/u);
  assert.match(snippet("connection", "connected") ?? "", /connected to host/u);
  assert.match(snippet("cafe", "accent") ?? "", /downtown/u);
  // The index keeps a letter that carries two marks, so "hộp" is not a match for "hop".
  assert.match(snippet("hop", "marks") ?? "", /by the pier/u);
});

it("backfills a bounded page without changing canonical data, and does not infer ownership of legacy knowledge", () => {
  const db = files.open({ dbPath: files.path("recall-backfill") });
  new SessionRepository(db).upsert({
    sessionId: "dm",
    sessionKey: "dm",
    kind: "dm",
    channel: "web",
    account: "operator",
    timestamp: now,
  });
  const meta = new ChatSessionMetaRepository(db);
  meta.ensure("dm", now, "default");
  meta.patch("dm", { origin: "operator" });
  const insert = db.prepare(`INSERT INTO memory_items
    (item_id, namespace, title, content, metadata_json, pinned, status, created_at, updated_at)
    VALUES (?, 'notes', 'Legacy', 'legacy kestrel fact', '{}', 0, 'active', ?, ?)`);
  for (let i = 0; i < 7; i++) insert.run(`legacy${i}`, now, now);
  db.prepare("DELETE FROM memory_recall_documents").run(); // simulate an older, not-yet-indexed corpus
  const repo = new MemoryRecallRepository(db);
  const page = repo.backfillPage({ limit: 3 });
  assert.equal(page.indexed, 3);
  assert.equal(page.hasMore, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_items").get<{ n: number }>()?.n, 7);
  assert.equal(
    repo.searchEligibleCorpus({ workspaceId: "default", sessionId: "dm", query: "kestrel", limit: 40 }).coverage
      .lexicalStatus,
    "building",
  );
  while (repo.backfillPage({ limit: 3 }).hasMore) {
    /* bounded pages, no full-corpus materialization */
  }
  assert.equal(
    repo.searchEligibleCorpus({ workspaceId: "default", sessionId: "dm", query: "kestrel", limit: 40 }).hits.length,
    7,
  );
});

it("repair page lists pseudo and missing vectors as stale", () => {
  const db = files.open({ dbPath: files.path("recall-embedding-repair") });
  const knowledge = new KnowledgeRepository(db);
  const target = "remote:fixture:2:goatcitadel-embedding-v1";
  const pseudo = "pseudo:pseudo-hash-v1:64:goatcitadel-embedding-v1";
  const owned = knowledge.createDocumentWithChunks(
    { namespace: "notes", title: "Owned", sourceType: "memory", sourceRef: "owned-note", workspaceId: "default" },
    [
      {
        content: "real target vector",
        embedding: [1, 0],
        embeddingMetadata: { provider: "remote", profileId: target },
      },
      { content: "pseudo vector", embedding: [0, 1], embeddingMetadata: { provider: "pseudo", profileId: pseudo } },
      { content: "no vector yet" },
    ],
  );
  knowledge.createDocumentWithChunks(
    { namespace: "notes", title: "Unowned legacy", sourceType: "memory", sourceRef: "legacy" },
    [{ content: "unowned legacy stays out of the re-index" }],
  );
  knowledge.createDocumentWithChunks(
    { namespace: "docs", title: "Ingested", sourceType: "file", sourceRef: "file.md", workspaceId: "default" },
    [{ content: "non-memory document stays out of the re-index" }],
  );
  const [, stalePseudo, missing] = owned.chunks;
  const repo = new MemoryRecallRepository(db);
  const page = repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 });
  assert.deepEqual(
    page.chunks.map((chunk) => chunk.chunkId),
    [stalePseudo!.chunkId, missing!.chunkId].sort(),
  );
  assert.ok(page.chunks.every((chunk) => chunk.workspaceId === "default"));
  assert.equal(page.chunks.find((chunk) => chunk.chunkId === stalePseudo!.chunkId)?.profileId, pseudo);
  assert.equal(page.chunks.find((chunk) => chunk.chunkId === missing!.chunkId)?.profileId, undefined);
  assert.equal(page.hasMore, false);
  assert.deepEqual(repo.countEmbeddingProfiles({ targetProfileId: target, targetDimensions: 2 }), {
    current: 1,
    stale: 2,
    total: 3,
  });

  const first = repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2, limit: 1 });
  assert.equal(first.chunks.length, 1);
  assert.equal(first.hasMore, true);
  const second = repo.listEmbeddingRepairPage({
    targetProfileId: target,
    targetDimensions: 2,
    after: first.after,
    limit: 1,
  });
  assert.equal(second.chunks.length, 1);
  assert.notEqual(second.chunks[0]?.chunkId, first.chunks[0]?.chunkId);

  const generation = repo.readGeneration();
  knowledge.updateChunkEmbedding(stalePseudo!.chunkId, [1, 0], { provider: "remote", profileId: target });
  knowledge.updateChunkEmbedding(missing!.chunkId, [0, 1], { provider: "remote", profileId: target });
  assert.ok(repo.readGeneration() > generation);
  assert.deepEqual(repo.countEmbeddingProfiles({ targetProfileId: target, targetDimensions: 2 }), {
    current: 3,
    stale: 0,
    total: 3,
  });
  assert.deepEqual(repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 }).chunks, []);

  const setVector = db.prepare("UPDATE knowledge_chunks SET embedding_json = @vector WHERE chunk_id = @chunkId");
  setVector.run({ vector: "malformed", chunkId: stalePseudo!.chunkId });
  setVector.run({ vector: "[]", chunkId: missing!.chunkId });
  const repairs = repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 }).chunks;
  assert.deepEqual(
    repairs.map((chunk) => chunk.chunkId),
    [stalePseudo!.chunkId, missing!.chunkId].sort(),
  );
  assert.deepEqual(repo.countEmbeddingProfiles({ targetProfileId: target, targetDimensions: 2 }), {
    current: 1,
    stale: 2,
    total: 3,
  });

  const snapshot = repairs[0]!;
  const metadata = { provider: "remote", profileId: target };
  assert.equal(repo.updateEmbeddingRepairChunk({ ...snapshot, content: "stale content" }, [1, 0], metadata), false);
  assert.equal(
    repo.updateEmbeddingRepairChunk({ ...snapshot, workspaceId: "another-workspace" }, [1, 0], metadata),
    false,
  );
  assert.equal(repo.updateEmbeddingRepairChunk(snapshot, [1, 0], metadata), true);
  assert.deepEqual(repo.countEmbeddingProfiles({ targetProfileId: target, targetDimensions: 2 }), {
    current: 2,
    stale: 1,
    total: 3,
  });

  knowledge.createDocumentWithChunks(
    { namespace: "notes", title: "Many", sourceType: "memory", sourceRef: "many", workspaceId: "default" },
    Array.from({ length: 201 }, (_, index) => ({ content: `note ${index}` })),
  );
  const firstCount = repo.countEmbeddingProfiles({ targetProfileId: target, targetDimensions: 2 });
  assert.equal(firstCount.total, 200);
  assert.ok(firstCount.after);
  const nextCount = repo.countEmbeddingProfiles({
    targetProfileId: target,
    targetDimensions: 2,
    after: firstCount.after,
  });
  assert.equal(nextCount.total, 4);
  assert.equal(nextCount.current + firstCount.current, 2);
  assert.equal(nextCount.after, undefined);
});

it("gives a saved learning one vector chunk that recall pages as the learning, never as knowledge", () => {
  const db = files.open({ dbPath: files.path("recall-learning-vector") });
  new SessionRepository(db).upsert({
    sessionId: "dm",
    sessionKey: "dm",
    kind: "dm",
    channel: "web",
    account: "operator",
    timestamp: now,
  });
  const meta = new ChatSessionMetaRepository(db);
  meta.ensure("dm", now, "default");
  meta.patch("dm", { origin: "operator" });
  new MemoryLearningRepository(db).insert({
    learningId: "l1",
    workspaceId: "default",
    key: "trace.fact.puppy",
    type: "repo_fact",
    insight: "Our puppy is named Biscuit.",
    confidence: 0.9,
    status: "trusted",
    sourceRefs: [{ sourceType: "manual", sourceRef: "operator" }],
    fileRefs: [],
    authority: "operator",
    createdAt: now,
    updatedAt: now,
  });
  const repo = new MemoryRecallRepository(db);
  const scope = { workspaceId: "default", sessionId: "dm" };
  const target = "llamacpp:nomic-embed-text-v1.5-q8_0:2:goatcitadel-embedding-v1";

  // The re-index fills the vector: the chunk starts missing, under the learning's workspace.
  const stale = repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 }).chunks;
  assert.deepEqual(
    stale.map((chunk) => [chunk.workspaceId, chunk.content]),
    [["default", "Our puppy is named Biscuit."]],
  );
  assert.deepEqual(repo.listVectorPage(scope).entries, []);
  new KnowledgeRepository(db).updateChunkEmbedding(stale[0]!.chunkId, [1, 0], {
    provider: "llamacpp",
    profileId: target,
  });
  assert.deepEqual(
    repo.listVectorPage(scope).entries.map((entry) => [entry.sourceType, entry.sourceRef]),
    [["memory_learning", "l1"]],
  );

  const hits = repo.searchEligibleCorpus({ ...scope, query: "puppy Biscuit", limit: 40 }).hits;
  assert.ok(hits.some((hit) => hit.sourceType === "memory_learning" && hit.sourceRef === "l1"));
  assert.ok(hits.every((hit) => hit.sourceType !== "knowledge_chunk"));

  db.prepare("UPDATE memory_learnings SET status = 'forgotten' WHERE learning_id = 'l1'").run();
  assert.deepEqual(repo.listVectorPage(scope).entries, []);
  // A forgotten learning is never re-embedded, so its text is not sent to a newly chosen embedding service.
  const other = "remote:fixture:2:goatcitadel-embedding-v1";
  assert.deepEqual(repo.listEmbeddingRepairPage({ targetProfileId: other, targetDimensions: 2 }).chunks, []);
  assert.deepEqual(repo.countEmbeddingProfiles({ targetProfileId: other, targetDimensions: 2 }), {
    current: 0,
    stale: 0,
    total: 0,
  });
  assert.equal(repo.isEmbeddingRepairChunkEligible(stale[0]!), false);
  // Forgotten while its embedding request was in flight: the returned vector is not saved.
  assert.equal(repo.updateEmbeddingRepairChunk(stale[0]!, [1, 0], { profileId: other }), false);
  db.prepare("UPDATE memory_learnings SET status = 'trusted' WHERE learning_id = 'l1'").run();
  assert.equal(repo.isEmbeddingRepairChunkEligible(stale[0]!), true);
  assert.equal(repo.isEmbeddingRepairChunkEligible({ ...stale[0]!, workspaceId: "other-workspace" }), false);
  assert.equal(repo.isEmbeddingRepairChunkEligible({ ...stale[0]!, content: "outdated text" }), false);
  assert.equal(repo.isEmbeddingRepairChunkEligible({ ...stale[0]!, chunkId: "no-such-chunk" }), false);
  db.prepare("UPDATE memory_learnings SET authority = 'agent_proposed' WHERE learning_id = 'l1'").run();
  assert.deepEqual(repo.listEmbeddingRepairPage({ targetProfileId: other, targetDimensions: 2 }).chunks, []);
  assert.equal(repo.isEmbeddingRepairChunkEligible(stale[0]!), false);
  assert.equal(repo.updateEmbeddingRepairChunk(stale[0]!, [1, 0], { profileId: other }), false);
  db.prepare("UPDATE memory_learnings SET authority = 'operator' WHERE learning_id = 'l1'").run();
  db.prepare("UPDATE memory_learnings SET insight = ? WHERE learning_id = 'l1'").run("Different insight.");
  assert.deepEqual(repo.listEmbeddingRepairPage({ targetProfileId: other, targetDimensions: 2 }).chunks, []);
  assert.equal(repo.isEmbeddingRepairChunkEligible(stale[0]!), false);
  assert.equal(repo.updateEmbeddingRepairChunk(stale[0]!, [1, 0], { profileId: other }), false);
});

it("excludes forgotten and expired memory items from embedding repair", () => {
  const db = files.open({ dbPath: files.path("recall-forgotten-item-repair") });
  const knowledge = new KnowledgeRepository(db);
  const insert =
    db.prepare(`INSERT INTO memory_items(item_id,workspace_id,namespace,title,content,metadata_json,pinned,status,created_at,updated_at)
    VALUES(?, 'default', 'notes', ?, ?, '{}', 0, ?, ?, ?)`);
  insert.run("kept", "Kept", "Still remembered.", "active", now, now);
  insert.run("gone", "Gone", "Forgotten text.", "forgotten", now, now);
  for (const id of ["kept", "gone"]) {
    const content = id === "kept" ? "Still remembered." : "Forgotten text.";
    const artifact = knowledge.createDocumentWithChunks(
      {
        namespace: "notes",
        title: id,
        sourceType: "memory",
        sourceRef: `memory-item:${id}`,
        workspaceId: "default",
        metadata: { memoryItemContentSha256: createHash("sha256").update(content).digest("hex") },
      },
      [{ content }],
    );
    db.prepare(
      `INSERT INTO memory_item_origins(item_id,workspace_id,source_session_id,source_created_at,
      source_lifecycle_id,source_incarnation,trust_level,upsert_key,artifact_doc_id)
      VALUES (?, 'default', 'dm', ?, '', 'test', 'trusted_operator', ?, ?)`,
    ).run(id, now, id, artifact.document.docId);
  }
  const repo = new MemoryRecallRepository(db);
  const target = "remote:fixture:2:goatcitadel-embedding-v1";
  assert.deepEqual(
    repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 }).chunks.map((chunk) => chunk.content),
    ["Still remembered."],
  );
  const request = { targetProfileId: target, targetDimensions: 2 };
  assert.deepEqual(repo.countEmbeddingProfiles(request), { current: 0, stale: 1, total: 1 });
  const [beforeExpiry] = repo.listEmbeddingRepairPage(request).chunks;
  assert.ok(beforeExpiry);
  const tampered = { ...beforeExpiry, content: "different artifact text" };
  db.prepare("UPDATE knowledge_chunks SET content = ? WHERE chunk_id = ?").run(tampered.content, tampered.chunkId);
  assert.deepEqual(repo.listEmbeddingRepairPage(request).chunks, []);
  assert.equal(repo.isEmbeddingRepairChunkEligible(tampered), false);
  assert.equal(repo.updateEmbeddingRepairChunk(tampered, [1, 0], { profileId: target }), false);
  db.prepare("UPDATE knowledge_chunks SET content = ? WHERE chunk_id = ?").run(
    beforeExpiry.content,
    beforeExpiry.chunkId,
  );
  db.prepare("UPDATE memory_items SET content = ? WHERE item_id = 'kept'").run("Edited canonical text.");
  assert.deepEqual(repo.listEmbeddingRepairPage(request).chunks, []);
  assert.equal(repo.isEmbeddingRepairChunkEligible(beforeExpiry), false);
  assert.equal(repo.updateEmbeddingRepairChunk(beforeExpiry, [1, 0], { profileId: target }), false);
  db.prepare("UPDATE memory_items SET content = ? WHERE item_id = 'kept'").run(beforeExpiry.content);
  assert.equal(repo.updateEmbeddingRepairChunk(beforeExpiry, [1, 0], { profileId: target }), true);
  db.prepare("UPDATE memory_items SET status = 'forgotten' WHERE item_id = 'kept'").run();
  assert.equal(repo.isEmbeddingRepairChunkEligible(beforeExpiry), false);
  assert.equal(repo.updateEmbeddingRepairChunk(beforeExpiry, [1, 0], { profileId: target }), false);
  db.prepare("UPDATE memory_items SET status = 'active' WHERE item_id = 'kept'").run();
  db.prepare("UPDATE memory_items SET expires_at = ? WHERE item_id = 'kept'").run("2000-01-01T00:00:00.000Z");
  assert.deepEqual(repo.listEmbeddingRepairPage(request).chunks, []);
  assert.deepEqual(repo.countEmbeddingProfiles(request), { current: 0, stale: 0, total: 0 });
  assert.equal(repo.isEmbeddingRepairChunkEligible(beforeExpiry), false);
  assert.equal(repo.updateEmbeddingRepairChunk(beforeExpiry, [1, 0], { profileId: target }), false);
});

it("backfills a vector chunk for trusted learnings saved before learnings were searched by meaning", () => {
  const db = files.open({ dbPath: files.path("recall-learning-backfill") });
  const insert = db.prepare(`INSERT INTO memory_learnings
    (learning_id, workspace_id, learning_key, learning_type, insight, confidence, status, source_refs_json, file_refs_json,
     authority, superseded_by_id, created_at, updated_at)
    VALUES (?, 'default', ?, 'repo_fact', ?, 0.9, ?, '[]', '[]', 'operator', NULL, ?, ?)`);
  insert.run("old-trusted", "k1", "Our puppy is named Biscuit.", "trusted", now, now);
  insert.run("old-proposed", "k2", "An unreviewed guess.", "proposed", now, now);
  const repo = new MemoryRecallRepository(db);
  const target = "llamacpp:nomic-embed-text-v1.5-q8_0:2:goatcitadel-embedding-v1";
  assert.deepEqual(repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 }).chunks, []);

  assert.equal(repo.backfillLearningVectorArtifacts({ limit: 50 }), 1);
  assert.deepEqual(
    repo.listEmbeddingRepairPage({ targetProfileId: target, targetDimensions: 2 }).chunks.map((chunk) => chunk.content),
    ["Our puppy is named Biscuit."],
  );
  assert.equal(repo.backfillLearningVectorArtifacts({ limit: 50 }), 0);
});

it("preserves carried source trust, scopes vector pages, and invalidates generations on document ownership changes", () => {
  const db = files.open({ dbPath: files.path("recall-knowledge-scope") });
  new SessionRepository(db).upsert({
    sessionId: "dm",
    sessionKey: "dm",
    kind: "dm",
    channel: "web",
    account: "operator",
    timestamp: now,
  });
  const meta = new ChatSessionMetaRepository(db);
  meta.ensure("dm", now, "default");
  meta.patch("dm", { origin: "operator" });
  const knowledge = new KnowledgeRepository(db);
  const owned = knowledge.createDocumentWithChunks(
    {
      namespace: "notes",
      title: "Kestrel source",
      sourceType: "memory",
      sourceRef: "explicit-note",
      workspaceId: "default",
      metadata: { ingestion: { trustLevel: "untrusted_external" } },
    },
    [
      {
        content: "Kestrel retained external evidence",
        embedding: [1, 0],
        embeddingMetadata: { provider: "remote", modelId: "fixture", dimensions: 2, version: "1" },
      },
    ],
  );
  knowledge.createDocumentWithChunks(
    { namespace: "notes", title: "Unowned legacy", sourceType: "memory", sourceRef: "legacy" },
    [{ content: "Kestrel foreign legacy", embedding: [1, 0] }],
  );
  const repo = new MemoryRecallRepository(db);
  const input = { workspaceId: "default", sessionId: "dm", query: "Kestrel", limit: 40 };
  const result = repo.searchEligibleCorpus(input);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.trustLevel, "untrusted_external");
  assert.equal(result.hits[0]?.documentSourceRef, "explicit-note");
  assert.equal(repo.listVectorPage(input).entries.length, 1);
  const wideVector = Array.from({ length: 16_384 }, () => 0.1234567890123456);
  assert.ok(JSON.stringify(wideVector).length > 200_000);
  const wideProfile = "remote:fixture:16384:goatcitadel-embedding-v1";
  knowledge.updateChunkEmbedding(owned.chunks[0]!.chunkId, wideVector, { profileId: wideProfile });
  assert.deepEqual(repo.listVectorPage(input).entries[0]?.vector, wideVector);
  assert.deepEqual(repo.countEmbeddingProfiles({ targetProfileId: wideProfile, targetDimensions: wideVector.length }), {
    current: 1,
    stale: 0,
    total: 1,
  });
  const generation = repo.readGeneration();
  db.prepare("UPDATE knowledge_documents SET workspace_id = 'foreign' WHERE doc_id = ?").run(owned.document.docId);
  assert.ok(repo.readGeneration() > generation);
  assert.deepEqual(repo.searchEligibleCorpus(input).hits, []);
  assert.deepEqual(repo.listVectorPage(input).entries, []);
});
