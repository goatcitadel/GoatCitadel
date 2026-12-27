import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ConflictError, type HookActionConfig, type HookRecord } from "@goatcitadel/contracts";
import { createPostgresRemoteStorage } from "./postgres/remote-storage.js";
import { createRemoteWorkerPostgresTestScope } from "./remote-worker-test-fixtures.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const connectionString = process.env.GOATCITADEL_TEST_POSTGRES_URL?.trim();

const webhook = (secretRef: string): HookActionConfig => ({
  type: "webhook",
  webhook: { url: "https://example.test/hook", secretRef },
});

test(
  "two PostgreSQL storage workers never bring back a signing secret that the other has replaced",
  { skip: !connectionString, timeout: 120_000 },
  async () => {
    assert.ok(connectionString);
    const scope = await createRemoteWorkerPostgresTestScope(connectionString, "workspace_hook_repo");
    const files = new TempSqliteFiles();
    const workers: ReturnType<typeof createPostgresRemoteStorage>[] = [];
    try {
      const url = new URL(connectionString);
      url.searchParams.set("options", `-csearch_path=${scope.schemaName}`);
      for (const id of ["a", "b"]) {
        const dir = path.dirname(files.path(`gc-workspace-hook-pg-${id}`));
        workers.push(
          createPostgresRemoteStorage({
            connection: { connectionString: url.toString(), database: url.pathname.slice(1) },
            migrationsTable: "schema_migrations",
            transcriptsDir: dir,
            auditDir: dir,
            startupWaitTimeoutMs: 60_000,
          }),
        );
      }
      await Promise.all(workers.map((worker) => worker.waitUntilReady()));
      const [a, b] = workers;
      assert.ok(a && b);

      const created = await a.workspaceHooks.create({
        workspaceId: "workspace-1",
        label: "Notify",
        trigger: "tool.call.after",
        mode: "observe",
        action: webhook("secret-0"),
      });
      const { workspaceId, hookId } = created;
      const save = (worker: typeof a, secretRef: string, readAction: HookActionConfig) =>
        worker.workspaceHooks.update(workspaceId, hookId, { action: webhook(secretRef) }, undefined, readAction);

      for (let round = 1; round <= 12; round += 1) {
        const { action } = await a.workspaceHooks.get(workspaceId, hookId);
        // Two edits based on the same action: one is saved, the other is told.
        const edits = await Promise.allSettled([save(a, `a-${round}`, action), save(b, `b-${round}`, action)]);
        const [saved] = edits.filter((edit) => edit.status === "fulfilled");
        const [refused] = edits.filter((edit) => edit.status === "rejected");
        assert.ok(saved && refused);
        assert.ok(refused.reason instanceof ConflictError);

        // A switch in one process while the other replaces the secret: both count.
        const enabled = round % 2 === 0;
        await Promise.all([
          a.workspaceHooks.update(workspaceId, hookId, { enabled }),
          save(b, `secret-${round}`, saved.value.action),
        ]);
        const now: HookRecord = await a.workspaceHooks.get(workspaceId, hookId);
        assert.deepEqual([now.enabled, now.action], [enabled, webhook(`secret-${round}`)]);
      }
    } finally {
      try {
        await Promise.allSettled(workers.map((worker) => worker.close()));
        await scope.teardown();
      } finally {
        files.cleanup();
      }
    }
  },
);
