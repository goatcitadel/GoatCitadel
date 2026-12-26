import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ChatWorkClaimRepository } from "./chat-work-claim-repo.js";
import { chatWorkClaimTests } from "./chat-work-claim.test-support.js";
import type { DatabaseClient } from "./db.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const files = new TempSqliteFiles();
let db: DatabaseClient;

/** The same database, keeping the text of every statement prepared through it. */
function recording(target: DatabaseClient, statements: string[]): DatabaseClient {
  return new Proxy(target, {
    get: (inner, property) => {
      if (property === "prepare") {
        return (sql: string) => {
          statements.push(sql);
          return inner.prepare(sql);
        };
      }
      const value = Reflect.get(inner, property) as unknown;
      return typeof value === "function" ? (value.bind(inner) as unknown) : value;
    },
  });
}

describe("what chats are working on, on SQLite", () => {
  before(() => {
    db = files.open({ dbPath: files.path("chat-work-claims") });
  });
  after(() => files.cleanup());

  chatWorkClaimTests(() => db);

  it("goes with its chat", () => {
    const [key] = db.prepare("PRAGMA foreign_key_list(chat_work_claims)").all<Record<string, string>>();
    assert.deepEqual([key?.table, key?.from, key?.on_delete], ["chat_session_meta", "session_id", "CASCADE"]);
  });

  it("reads through indexes, however much other chats have done", () => {
    const statements: string[] = [];
    const claims = new ChatWorkClaimRepository(recording(db, statements));
    claims.listOverlaps("chat", 16);
    claims.followSearch({ waitId: "wait", searchId: "search" });
    claims.claimSearch({ claimId: "claim", sessionId: "chat", runId: "run", workKey: "key", at: "" });
    const reads = statements.filter((sql) => /^\s*SELECT\b/u.test(sql));
    assert.ok(reads.length >= 4, `only ${reads.length} reads were prepared`);
    for (const sql of reads) {
      const names = [...sql.matchAll(/@(\w+)/gu)].map(([, name]) => name!);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all<{ detail: string }>(Object.fromEntries(names.map((name) => [name, "1"])))
        .map(({ detail }) => detail);
      assert.deepEqual(
        plan.filter((detail) => detail.startsWith("SCAN")),
        [],
        plan.join("\n"),
      );
    }
  });
});
