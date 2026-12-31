import { afterEach, describe } from "node:test";
import { agentExecutionTests } from "./agent-executions.test-support.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

describe("agents in admitted work, on SQLite", () => {
  agentExecutionTests(() => tempDbs.open({ dbPath: tempDbs.path("goatcitadel-agent-executions") }));
});
