import { afterEach, describe } from "node:test";
import { agentTestStoreTests } from "./agent-tests.test-support.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

describe("tests of agents, on SQLite", () => {
  agentTestStoreTests(() => tempDbs.open({ dbPath: tempDbs.path("goatcitadel-agent-tests") }));
});
