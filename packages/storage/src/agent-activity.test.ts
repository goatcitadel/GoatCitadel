import { afterEach, describe } from "node:test";
import { agentActivityTests } from "./agent-activity.test-support.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

describe("agent activity, on SQLite", () => {
  agentActivityTests(() => tempDbs.open({ dbPath: tempDbs.path("goatcitadel-agent-activity") }));
});
