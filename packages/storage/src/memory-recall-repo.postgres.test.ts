import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";
import { createPostgresRemoteStorage } from "./postgres/remote-storage.js";
import { PostgresDatabaseClient } from "./postgres/client.js";
import { runPostgresMigrations } from "./postgres/migrator.js";
import { POSTGRES_MIGRATIONS } from "./postgres/migrations.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();
const TARGET_PROFILE = "llamacpp:nomic-embed-text-v1.5-q8_0:768:goatcitadel-embedding-v1";
const PSEUDO_PROFILE = "pseudo:pseudo-hash-v1:64:goatcitadel-embedding-v1";
/** The newest PostgreSQL migration when the re-index landed; it needs no schema change. */
const REINDEX_BASELINE_VERSION = 241;

async function cleanUpPostgresFixture(steps: Array<() => Promise<unknown>>): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "PostgreSQL memory recall fixture cleanup failed");
  }
}

for (const lineage of ["fresh", "upgraded"] as const) {
  test(
    `real PostgreSQL ${lineage} re-index pages stale vectors and bumps generation`,
    { skip: !connectionString, timeout: 240_000 },
    async (t) => {
      assert.ok(connectionString);
      const schema = `memory_reindex_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const admin = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 10_000 });
      const scoped = new URL(connectionString);
      scoped.searchParams.set("options", `-csearch_path=${schema}`);
      // Seeds go through the schema's search_path: the recall triggers name their tables unqualified.
      const seed = new Pool({ connectionString: scoped.toString(), max: 1, connectionTimeoutMillis: 10_000 });
      const root = await mkdtemp(path.join(os.tmpdir(), "gc-memory-reindex-pg-"));
      const db = new PostgresDatabaseClient({
        connectionString: scoped.toString(),
        database: scoped.pathname.slice(1),
      });
      const cleanupSteps: Array<() => Promise<unknown>> = [
        () => db.close(),
        () => seed.end(),
        () => admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`),
        () => admin.end(),
        () => rm(root, { recursive: true, force: true }),
      ];
      t.after(() => cleanUpPostgresFixture(cleanupSteps));
      await admin.query(`CREATE SCHEMA ${schema}`);
      const pseudoMetadata = JSON.stringify({ provider: "pseudo", profileId: PSEUDO_PROFILE, dimensions: 2 });
      let seededIds: string[] = [];
      if (lineage === "upgraded") {
        // Install the re-index baseline and seed vectors before applying later migrations.
        await runPostgresMigrations(
          db,
          POSTGRES_MIGRATIONS.filter((migration) => migration.version <= REINDEX_BASELINE_VERSION),
        );
        await seed.query(`INSERT INTO knowledge_documents
            (doc_id, namespace, source_type, source_ref, title, metadata_json, created_at, workspace_id)
            VALUES ('legacy-doc', 'notes', 'memory', 'legacy-note', 'Legacy', '{}', '2026-11-01', 'default')`);
        seededIds = ["legacy-a", "legacy-b"];
        for (const [seq, chunkId] of seededIds.entries()) {
          await seed.query(
            `INSERT INTO knowledge_chunks
              (chunk_id, doc_id, seq, content, embedding_json, embedding_metadata_json, token_estimate, created_at)
              VALUES ($1, 'legacy-doc', $2, $3, '[0,1]', $4, 4, '2026-11-01')`,
            [chunkId, seq, `legacy pseudo memory ${seq}`, pseudoMetadata],
          );
        }
      }
      const applied = await runPostgresMigrations(db, POSTGRES_MIGRATIONS);
      if (lineage === "upgraded") {
        const laterVersions = POSTGRES_MIGRATIONS.filter(({ version }) => version > REINDEX_BASELINE_VERSION).map(
          ({ version }) => version,
        );
        assert.deepEqual(applied.appliedVersions, laterVersions);
      }
      assert.deepEqual((await runPostgresMigrations(db, POSTGRES_MIGRATIONS)).appliedVersions, []);
      const worker = createPostgresRemoteStorage({
        connection: { connectionString: scoped.toString(), database: scoped.pathname.slice(1) },
        migrationsTable: "schema_migrations",
        transcriptsDir: path.join(root, "transcripts"),
        auditDir: path.join(root, "audit"),
        startupWaitTimeoutMs: 120_000,
      });
      cleanupSteps.unshift(() => worker.close());
      await worker.waitUntilReady();
      if (lineage === "fresh") {
        const created = await worker.knowledge.createDocumentWithChunks(
          {
            namespace: "notes",
            sourceType: "memory",
            sourceRef: "fresh-note",
            title: "Fresh",
            workspaceId: "default",
          },
          [
            { content: "fresh pseudo memory", embedding: [0, 1], embeddingMetadata: JSON.parse(pseudoMetadata) },
            { content: "fresh memory without a vector" },
          ],
        );
        seededIds = created.chunks.map((chunk) => chunk.chunkId);
      }
      const currentDoc = await worker.knowledge.createDocumentWithChunks(
        {
          namespace: "notes",
          sourceType: "memory",
          sourceRef: "current-note",
          title: "Current",
          workspaceId: "default",
        },
        [{ content: "wrong vector dimensions", embedding: [1, 0], embeddingMetadata: { profileId: TARGET_PROFILE } }],
      );
      await worker.knowledge.createDocumentWithChunks(
        { namespace: "notes", sourceType: "memory", sourceRef: "unowned", title: "Unowned" },
        [{ content: "unowned legacy stays out" }],
      );
      assert.deepEqual(
        await worker.memoryRecall.countEmbeddingProfiles({ targetProfileId: TARGET_PROFILE, targetDimensions: 768 }),
        {
          current: 0,
          stale: 3,
          total: 3,
        },
      );
      const repairQuery = {
        targetProfileId: TARGET_PROFILE,
        targetDimensions: 768,
      };
      const expectedIds = [...seededIds, currentDoc.chunks[0]!.chunkId].sort();
      const page = await worker.memoryRecall.listEmbeddingRepairPage({ ...repairQuery, limit: 32 });
      assert.deepEqual(page.chunks.map((chunk) => chunk.chunkId).sort(), expectedIds);
      assert.ok(page.chunks.every((chunk) => chunk.workspaceId === "default"));
      assert.equal(page.hasMore, false);
      const pagedIds: string[] = [];
      let after: typeof page.after;
      for (const [index] of expectedIds.entries()) {
        const next = await worker.memoryRecall.listEmbeddingRepairPage({ ...repairQuery, after, limit: 1 });
        assert.equal(next.chunks.length, 1);
        pagedIds.push(next.chunks[0]!.chunkId);
        assert.equal(next.hasMore, index < expectedIds.length - 1);
        after = next.after;
      }
      assert.deepEqual(pagedIds.sort(), expectedIds);
      const targetVector = Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));
      for (const chunk of page.chunks) {
        const generation = await worker.memoryRecall.readGeneration();
        const metadata = { profileId: TARGET_PROFILE };
        assert.equal(
          await worker.memoryRecall.updateEmbeddingRepairChunk({ ...chunk, content: "stale" }, targetVector, metadata),
          false,
        );
        assert.equal(await worker.memoryRecall.readGeneration(), generation);
        assert.equal(await worker.memoryRecall.updateEmbeddingRepairChunk(chunk, targetVector, metadata), true);
        assert.ok((await worker.memoryRecall.readGeneration()) > generation);
      }
      assert.deepEqual(
        await worker.memoryRecall.countEmbeddingProfiles({ targetProfileId: TARGET_PROFILE, targetDimensions: 768 }),
        {
          current: 3,
          stale: 0,
          total: 3,
        },
      );
      assert.deepEqual(
        (
          await worker.memoryRecall.listEmbeddingRepairPage({
            targetProfileId: TARGET_PROFILE,
            targetDimensions: 768,
          })
        ).chunks,
        [],
      );
      await seed.query(`INSERT INTO memory_learnings
          (learning_id, workspace_id, learning_key, learning_type, insight, confidence, status, source_refs_json,
           file_refs_json, authority, created_at, updated_at)
          VALUES ('managed-learn', 'default', 'managed', 'repo_fact', 'Current insight', 0.9, 'trusted', '[]',
          '[]', 'operator', '2026-11-01', '2026-11-01')`);
      assert.equal(await worker.memoryRecall.backfillLearningVectorArtifacts(), 1);
      const repairTarget = { targetProfileId: TARGET_PROFILE, targetDimensions: 768 };
      const [managed] = (await worker.memoryRecall.listEmbeddingRepairPage(repairTarget)).chunks;
      assert.ok(managed);
      assert.equal(
        await worker.memoryRecall.updateEmbeddingRepairChunk(managed, targetVector, { profileId: TARGET_PROFILE }),
        true,
      );
      await seed.query("UPDATE knowledge_chunks SET content = 'Different chunk' WHERE chunk_id = $1", [
        managed.chunkId,
      ]);
      const altered = { ...managed, content: "Different chunk" };
      assert.equal(await worker.memoryRecall.isEmbeddingRepairChunkEligible(altered), false);
      assert.equal(
        await worker.memoryRecall.updateEmbeddingRepairChunk(altered, targetVector, { profileId: TARGET_PROFILE }),
        false,
      );
      await seed.query("UPDATE knowledge_chunks SET content = $1 WHERE chunk_id = $2", [
        managed.content,
        managed.chunkId,
      ]);
      await seed.query("UPDATE memory_learnings SET insight = 'Edited insight' WHERE learning_id = 'managed-learn'");
      assert.equal(await worker.memoryRecall.isEmbeddingRepairChunkEligible(managed), false);
      assert.equal(
        await worker.memoryRecall.updateEmbeddingRepairChunk(managed, targetVector, { profileId: TARGET_PROFILE }),
        false,
      );
    },
  );
}
test(
  "real PostgreSQL worker graph indexes scoped history and rejects stale recall after forgetting",
  { skip: !connectionString, timeout: 240_000 },
  async (t) => {
    assert.ok(connectionString);
    const scope = await createRemoteWorkerPostgresTestScope(connectionString, "memory_corpus");
    const cleanupSteps: Array<() => Promise<unknown>> = [() => scope.teardown()];
    t.after(() => cleanUpPostgresFixture(cleanupSteps));
    const root = await mkdtemp(path.join(os.tmpdir(), "gc-memory-worker-"));
    cleanupSteps.push(async () => {
      if (
        !path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) ||
        !path.basename(root).startsWith("gc-memory-worker-")
      ) {
        throw new Error("Unsafe fixture cleanup path");
      }
      await rm(root, { recursive: true, force: true });
    });
    const scoped = new URL(connectionString);
    scoped.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
    const worker = createPostgresRemoteStorage({
      connection: { connectionString: scoped.toString(), database: scoped.pathname.slice(1) },
      migrationsTable: "schema_migrations",
      transcriptsDir: path.join(root, "transcripts"),
      auditDir: path.join(root, "audit"),
      startupWaitTimeoutMs: 120_000,
    });
    cleanupSteps.unshift(() => worker.close());
    try {
      await worker.waitUntilReady();
      const now = "2026-11-18T00:00:00.000Z";
      await worker.sessions.upsert({
        sessionId: "dm",
        sessionKey: "dm",
        kind: "dm",
        channel: "web",
        account: "operator",
        timestamp: now,
      });
      await worker.chatSessionMeta.ensure("dm", now, "default");
      await worker.chatSessionMeta.patch("dm", { origin: "operator" });
      await worker.chatMessages.upsert({
        sessionId: "dm",
        messageId: "pg-user",
        role: "user",
        actorType: "user",
        actorId: "operator",
        sourceAuthority: "operator",
        content: "Keep the original requirement. " + "x".repeat(500),
        timestamp: now,
      });
      await worker.chatMessages.upsert({
        sessionId: "dm",
        messageId: "pg-assistant",
        role: "assistant",
        actorType: "agent",
        actorId: "assistant",
        sourceAuthority: "agent_proposed",
        content: "Completed the review",
        timestamp: now,
      });
      await worker.chatTurnTraces.create({
        sessionId: "dm",
        turnId: "pg-turn",
        userMessageId: "pg-user",
        assistantMessageId: "pg-assistant",
        status: "completed",
        finishedAt: now,
        completion: { status: "complete", repaired: false, providerCallCount: 1 },
        mode: "chat",
        webMode: "off",
        memoryMode: "auto",
        thinkingLevel: "standard",
      });
      const sourceInput = { workspaceId: "default", sessionId: "dm", turnIds: ["pg-turn"] };
      const source = await worker.memoryLearnings.readConsolidationSource(sourceInput);
      const operatorSource = await worker.memoryLearnings.readOperatorSource({
        workspaceId: "default",
        sessionId: "dm",
        messageId: "pg-user",
      });
      assert.ok(source);
      assert.ok(operatorSource);
      scope.db
        .prepare("UPDATE chat_messages SET content=content || ' late correction' WHERE message_id='pg-user'")
        .run();
      assert.notEqual(
        (await worker.memoryLearnings.readConsolidationSource(sourceInput))?.sourceHash,
        source.sourceHash,
      );
      assert.notEqual(
        (
          await worker.memoryLearnings.readOperatorSource({
            workspaceId: "default",
            sessionId: "dm",
            messageId: "pg-user",
          })
        )?.sourceHash,
        operatorSource.sourceHash,
      );
      const old = await worker.memoryLearnings.insert({
        learningId: "pg-old",
        workspaceId: "default",
        key: "Kestrel",
        type: "operator_preference",
        insight: "Kestrel deploys on port 45433",
        confidence: 0.8,
        status: "trusted",
        authority: "operator",
        sourceRefs: [],
        fileRefs: [],
        createdAt: now,
        updatedAt: now,
      });
      const request = { workspaceId: "default", sessionId: "dm", query: "Kestrel port", limit: 40 };
      const result = await worker.memoryRecall.searchEligibleCorpus(request);
      assert.equal(result.hits[0]?.sourceRef, "pg-old");
      assert.equal(result.hits[0]?.sourceHash, old.sourceHash);
      assert.equal(result.coverage.lexicalStatus, "ready");
      // "Kestrel deploys on port 45433" is found by another form of the word.
      const wordForm = await worker.memoryRecall.searchEligibleCorpus({ ...request, query: "deployed" });
      assert.equal(wordForm.hits[0]?.sourceRef, "pg-old");
      assert.deepEqual(
        (await worker.memoryRecall.searchEligibleCorpus({ ...request, workspaceId: "foreign" })).hits,
        [],
      );
      const document = await worker.knowledge.createDocumentWithChunks(
        {
          namespace: "notes",
          sourceType: "memory",
          sourceRef: "operator-note",
          title: "Scoped note",
          workspaceId: "default",
        },
        [{ content: "Kestrel accepts only a local connection" }],
      );
      const notes = await worker.memoryRecall.searchEligibleCorpus({ ...request, sourceTypes: ["knowledge_chunk"] });
      assert.equal(notes.hits[0]?.docId, document.document.docId);
      await worker.knowledge.createDocumentWithChunks(
        { namespace: "notes", sourceType: "memory", sourceRef: "legacy", title: "Unowned" },
        [{ content: "Kestrel legacy must stay outside recall" }],
      );
      assert.equal(
        (await worker.memoryRecall.searchEligibleCorpus({ ...request, sourceTypes: ["knowledge_chunk"] })).hits.length,
        1,
      );
      scope.db.prepare("UPDATE memory_learnings SET status = 'forgotten' WHERE learning_id = ?").run("pg-old");
      assert.deepEqual(
        await worker.memoryRecall.getEligibleSources({
          workspaceId: "default",
          sessionId: "dm",
          sources: [{ sourceType: "memory_learning", sourceRef: "pg-old" }],
        }),
        [],
      );
      assert.equal(
        (await worker.memoryRecall.searchEligibleCorpus(request)).hits.some((hit) => hit.sourceRef === "pg-old"),
        false,
      );
      await worker.memoryConsolidationProgress.readProgress("default");
    } catch (error) {
      t.diagnostic(error instanceof Error ? (error.stack ?? error.message) : String(error));
      throw error;
    }
  },
);
