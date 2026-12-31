import { afterEach, describe } from "node:test";
import { agentProfileRevisionTests } from "./agent-profile-revisions.test-support.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

describe("saved versions of an agent, on SQLite", () => {
  agentProfileRevisionTests(() => tempDbs.open({ dbPath: tempDbs.path("goatcitadel-agent-revisions") }));
});
