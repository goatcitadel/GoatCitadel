import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ChatSessionMetaRepository } from "./chat-session-meta-repo.js";
import type { DatabaseClient } from "./db.js";
import { MemoryRecallRepository } from "./memory-recall-repo.js";
import { upgradeMemoryRecallWordForms } from "./memory-recall-schema.js";
import { SessionRepository } from "./session-repo.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const files = new TempSqliteFiles();
afterEach(() => files.cleanup());
const now = "2026-12-23T00:00:00.000Z";

function openWithSession(name: string): DatabaseClient {
  const db = files.open({ dbPath: files.path(name) });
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
  return db;
}

function saveMemory(db: DatabaseClient, itemId: string, content: string): void {
  db.prepare(
    `INSERT INTO memory_items
      (item_id, namespace, title, content, metadata_json, pinned, status, created_at, updated_at, workspace_id)
      VALUES (?, 'notes', 'Note', ?, '{}', 0, 'active', ?, ?, 'default')`,
  ).run(itemId, content, now, now);
}

const refs = (db: DatabaseClient, query: string) =>
  new MemoryRecallRepository(db)
    .searchEligibleCorpus({ workspaceId: "default", sessionId: "dm", query, limit: 10 })
    .hits.map((hit) => hit.sourceRef);

it("finds a memory that uses another form of the word", () => {
  const db = openWithSession("word-forms");
  saveMemory(db, "run", "Goes for a run by the river every morning.");
  saveMemory(db, "puppies", "Fostered two puppies last spring.");
  saveMemory(db, "zurich", "Lived in Zürich.");
  saveMemory(db, "shopping", "Buys oat milk on Fridays.");
  assert.deepEqual(refs(db, "running"), ["run"]);
  assert.deepEqual(refs(db, "puppy"), ["puppies"]);
  assert.deepEqual(refs(db, "zurich"), ["zurich"]);
  assert.deepEqual(refs(db, "nonexistentnebula"), []);
});

it("starts the snippet near another form of the word in a long memory", () => {
  const db = openWithSession("word-form-snippet");
  saveMemory(db, "long", `${"Unrelated words. ".repeat(200)}Goes for a run by the river.`);
  const [hit] = new MemoryRecallRepository(db).searchEligibleCorpus({
    workspaceId: "default",
    sessionId: "dm",
    query: "running",
    limit: 1,
  }).hits;
  assert.match(hit!.snippet, /Goes for a run by the river/u);
});

it("centres the snippet on the telling word of a question, not on a short one inside other words", () => {
  const db = openWithSession("word-form-question");
  saveMemory(db, "long", `${"Interesting documents. ".repeat(200)}Goes for a run by the river.`);
  const [hit] = new MemoryRecallRepository(db).searchEligibleCorpus({
    workspaceId: "default",
    sessionId: "dm",
    query: "where do I go running in the town",
    limit: 1,
  }).hits;
  assert.match(hit!.snippet, /Goes for a run by the river/u);
});

it("re-indexes memories saved before the upgrade and keeps the index in step afterwards", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE memory_recall_documents (
      source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, search_text TEXT NOT NULL,
      PRIMARY KEY (source_kind, source_ref)
    );
    CREATE VIRTUAL TABLE memory_recall_fts USING fts5(search_text, content='memory_recall_documents', content_rowid='rowid', tokenize='unicode61');
    CREATE TRIGGER memory_recall_fts_insert AFTER INSERT ON memory_recall_documents BEGIN
      INSERT INTO memory_recall_fts(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
    END;
    CREATE TRIGGER memory_recall_fts_delete AFTER DELETE ON memory_recall_documents BEGIN
      INSERT INTO memory_recall_fts(memory_recall_fts, rowid, search_text) VALUES ('delete', OLD.rowid, OLD.search_text);
    END;
    INSERT INTO memory_recall_documents VALUES ('memory_item', 'old', 'Goes for a run');
  `);
  const count = (word: string) =>
    Number(
      (
        db.prepare("SELECT COUNT(*) AS n FROM memory_recall_fts WHERE memory_recall_fts MATCH ?").get(`"${word}"`) as {
          n: number;
        }
      ).n,
    );
  assert.equal(count("running"), 0);
  upgradeMemoryRecallWordForms(db);
  assert.equal(count("running"), 1);
  db.exec("INSERT INTO memory_recall_documents VALUES ('memory_item', 'new', 'Two puppies')");
  assert.equal(count("puppy"), 1);
  db.exec("DELETE FROM memory_recall_documents WHERE source_ref = 'old'");
  assert.equal(count("run"), 0);
  db.exec("INSERT INTO memory_recall_fts(memory_recall_fts) VALUES ('integrity-check')");
  db.close();
});
