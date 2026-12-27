import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictError } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";
import { OperatorProfileRepository, type OperatorProfileUpsertInput } from "./operator-profile-repo.js";
import { PostgresSyncDatabaseClient } from "./postgres/sync.js";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

test(
  "PostgreSQL refuses a profile write when another connection saved after its read",
  { skip: !connectionString },
  async () => {
    const scope = await createRemoteWorkerPostgresTestScope(connectionString!, "operator_profile");
    const secondUrl = new URL(connectionString!);
    secondUrl.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
    const second = new PostgresSyncDatabaseClient({
      connectionString: secondUrl.toString(),
      database: decodeURIComponent(secondUrl.pathname.slice(1)) || "postgres",
      pool: { max: 1 },
    });
    try {
      const input = (summary: string, expectedRevision?: number): OperatorProfileUpsertInput => ({
        operatorProfileId: "op_race",
        workspaceId: "default",
        summary,
        facts: [],
        expectedRevision,
      });
      const other = new OperatorProfileRepository(second);
      other.upsert(input("Start."));

      let isFirstRead = true;
      const late = new OperatorProfileRepository(
        afterEachRead(scope.db, () => {
          if (!isFirstRead) return;
          isFirstRead = false;
          other.upsert(input("Saved meanwhile.", 1));
        }),
      );
      assert.throws(() => late.upsertCapturingPrior(input("Late.", 1)), ConflictError);
      assert.equal(isFirstRead, false);
      assert.deepEqual([other.get("op_race")?.summary, other.get("op_race")?.revision], ["Saved meanwhile.", 2]);
    } finally {
      second.close();
      await scope.teardown();
    }
  },
);

/** The same database, but `then` runs after each single-row read: where another process could save. */
function afterEachRead(db: DatabaseClient, then: () => void): DatabaseClient {
  return new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "prepare") return value.bind(target);
      return (sql: string) => {
        const statement = target.prepare(sql);
        return {
          ...statement,
          run: (...args: never[]) => statement.run(...args),
          all: (...args: never[]) => statement.all(...args),
          get: (...args: never[]) => {
            const row: unknown = statement.get(...args);
            then();
            return row;
          },
        };
      };
    },
  });
}
