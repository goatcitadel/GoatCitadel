import { after, before, describe } from "node:test";
import { agentNoteTests } from "./agent-notes.test-support.js";
import type { DatabaseClient } from "./db.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

describe("agents' own notes, on SQLite", () => {
  const files = new TempSqliteFiles();
  let db: DatabaseClient;
  before(() => {
    db = files.open({ dbPath: files.path("goatcitadel-agent-notes") });
  });
  after(() => files.cleanup());
  agentNoteTests(() => db);
});
