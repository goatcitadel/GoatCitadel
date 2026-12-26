import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { ConflictError, ValidationError, type HookActionConfig } from "@goatcitadel/contracts";
import { WorkspaceHookRepository } from "./workspace-hook-repo.js";
import { createDatabase } from "./sqlite.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createRepoWithDb(): { repo: WorkspaceHookRepository; db: ReturnType<typeof createDatabase> } {
  const dbPath = tempDbs.path("goatcitadel-workspace-hook");
  const db = tempDbs.open({ dbPath });
  return {
    repo: new WorkspaceHookRepository(db),
    db,
  };
}

function webhook(url = " https://example.test/hook ", secret = " secret-token "): HookActionConfig {
  return {
    type: "webhook",
    webhook: {
      url,
      secret,
    },
  };
}

describe("WorkspaceHookRepository", () => {
  it("creates, lists, filters, updates, and deletes workspace hooks", () => {
    const { repo } = createRepoWithDb();

    assert.deepEqual(repo.list("workspace-1"), []);
    assert.throws(
      () => repo.get("workspace-1", "missing-hook"),
      (error: unknown) => error instanceof ValidationError && /Unknown hook/.test(error.message),
    );
    assert.throws(
      () =>
        repo.create({
          workspaceId: "workspace-1",
          label: " ",
          trigger: "llm.request.before",
          mode: "mutate",
          action: webhook(),
        }),
      (error: unknown) => error instanceof ValidationError && /label/.test(error.message),
    );
    assert.throws(
      () =>
        repo.create({
          workspaceId: "workspace-1",
          label: "Broken",
          trigger: "llm.request.before",
          mode: "mutate",
          action: { type: "unsupported" } as unknown as HookActionConfig,
        }),
      (error: unknown) => error instanceof ValidationError && /Unsupported hook action/.test(error.message),
    );
    assert.throws(
      () =>
        repo.create({
          workspaceId: "workspace-1",
          label: "Broken",
          trigger: "llm.request.before",
          mode: "mutate",
          action: { type: "webhook", webhook: { url: " " } },
        }),
      (error: unknown) => error instanceof ValidationError && /action\.webhook\.url/.test(error.message),
    );

    const lowPriority = repo.create(
      {
        workspaceId: "workspace-1",
        label: " Low priority ",
        trigger: "llm.request.before",
        mode: "observe",
        enabled: false,
        priority: -50_000,
        timeoutMs: 50,
        action: webhook(" https://example.test/low ", " "),
      },
      "2026-03-24T10:00:00.000Z",
    );
    assert.match(lowPriority.hookId, /^hook_[0-9a-f]{24}$/);
    assert.equal(lowPriority.label, "Low priority");
    assert.equal(lowPriority.phase, "before");
    assert.equal(lowPriority.enabled, false);
    assert.equal(lowPriority.priority, -10_000);
    assert.equal(lowPriority.timeoutMs, 250);
    assert.equal(lowPriority.failPolicy, "open");
    assert.equal(lowPriority.dataScope, "metadata");
    assert.deepEqual(lowPriority.action, {
      type: "webhook",
      webhook: {
        url: "https://example.test/low",
      },
    });

    const highPriority = repo.create(
      {
        workspaceId: "workspace-1",
        label: "High priority",
        trigger: "tool.call.after",
        mode: "intercept",
        priority: 50_000,
        timeoutMs: 120_000,
        failPolicy: "closed",
        action: webhook("https://example.test/high", "keep"),
      },
      "2026-03-24T10:01:00.000Z",
    );
    assert.equal(highPriority.phase, "after");
    assert.equal(highPriority.priority, 10_000);
    assert.equal(highPriority.timeoutMs, 60_000);
    assert.equal(highPriority.failPolicy, "closed");

    const managed = repo.create(
      {
        workspaceId: "workspace-1",
        label: "Managed shape",
        trigger: "agent.finalize.before",
        mode: "intercept",
        action: {
          type: "managed_package",
          managedPackage: { packageId: "candidate-hook", manifestHash: "a".repeat(64) },
        },
      },
      "2026-03-24T10:01:30.000Z",
    );
    assert.deepEqual(managed.action, {
      type: "managed_package",
      managedPackage: { packageId: "candidate-hook", manifestHash: "a".repeat(64) },
    });

    assert.deepEqual(
      repo.list("workspace-1", Number.NaN).map((hook) => hook.hookId),
      [highPriority.hookId, managed.hookId, lowPriority.hookId],
    );
    assert.deepEqual(
      repo.list("workspace-1", 20).map((hook) => hook.hookId),
      [highPriority.hookId, managed.hookId, lowPriority.hookId],
    );
    assert.deepEqual(repo.listByTrigger("workspace-1", "llm.request.before"), []);
    assert.deepEqual(
      repo.listByTrigger("workspace-1", "tool.call.after", 0).map((hook) => hook.hookId),
      [highPriority.hookId],
    );

    const updated = repo.update(
      "workspace-1",
      lowPriority.hookId,
      {
        label: "Enabled request hook",
        enabled: true,
        priority: 125,
        timeoutMs: 1_500,
        failPolicy: "closed",
        action: webhook("https://example.test/request", "next"),
      },
      "2026-03-24T10:05:00.000Z",
    );
    assert.equal(updated.label, "Enabled request hook");
    assert.equal(updated.enabled, true);
    assert.equal(updated.priority, 125);
    assert.equal(updated.timeoutMs, 1_500);
    assert.equal(updated.failPolicy, "closed");
    assert.equal(updated.updatedAt, "2026-03-24T10:05:00.000Z");
    assert.deepEqual(
      repo.listByTrigger("workspace-1", "llm.request.before").map((hook) => hook.hookId),
      [updated.hookId],
    );

    assert.equal(repo.delete("workspace-1", "missing-hook"), false);
    assert.equal(repo.delete("workspace-1", updated.hookId), true);
    assert.throws(() => repo.update("workspace-1", updated.hookId, { label: "gone" }), /Unknown hook/);
  });

  it("changes an action only while the hook still has the one it was based on", () => {
    const { repo } = createRepoWithDb();
    const read = repo.create({
      workspaceId: "workspace-1",
      label: "Notify",
      trigger: "tool.call.after",
      mode: "observe",
      action: webhook("https://example.test/first", "first"),
    });
    const save = (action: HookActionConfig, readAction?: HookActionConfig) =>
      repo.update("workspace-1", read.hookId, { label: "Renamed", action }, undefined, readAction);

    // Another edit of the same hook that leaves its action alone doesn't get in the way.
    repo.update("workspace-1", read.hookId, { enabled: false });
    const replaced = save(webhook("https://example.test/first", "second"), read.action);
    assert.deepEqual(replaced.action, webhook("https://example.test/first", "second"));
    assert.equal(replaced.enabled, false);

    // This one still carries the first secret, which would come back with it.
    assert.throws(
      () => save(webhook("https://example.test/moved", "first"), read.action),
      (error: unknown) => error instanceof ConflictError && /changed while you were editing/.test(error.message),
    );
    assert.deepEqual(repo.get("workspace-1", read.hookId), replaced);
    assert.deepEqual(
      save(webhook("https://example.test/moved", "third"), replaced.action).action,
      webhook("https://example.test/moved", "third"),
    );
  });

  it("writes the stored action only when an edit changes it", () => {
    const { repo, db } = createRepoWithDb();
    const { hookId } = repo.create({
      workspaceId: "workspace-1",
      label: "Notify",
      trigger: "tool.call.after",
      mode: "observe",
      action: webhook("https://example.test/first", "first"),
    });
    // How an older version stored it: without the scope. A switch must not write back what it read before.
    const older = JSON.stringify(webhook("https://example.test/first", "first"));
    db.prepare("UPDATE workspace_hooks SET action_json = ? WHERE hook_id = ?").run(older, hookId);
    const stored = () => db.prepare("SELECT action_json FROM workspace_hooks WHERE hook_id = ?").get(hookId);

    assert.equal(repo.update("workspace-1", hookId, { enabled: false }).enabled, false);
    assert.deepEqual({ ...(stored() as object) }, { action_json: older });
    assert.equal(repo.update("workspace-1", hookId, { dataScope: "content" }).dataScope, "content");
    assert.notDeepEqual({ ...(stored() as object) }, { action_json: older });
  });

  it("rejects malformed action JSON from persisted rows", () => {
    const { repo, db } = createRepoWithDb();
    db.prepare(
      `
      INSERT INTO workspace_hooks (
        hook_id,
        workspace_id,
        label,
        trigger,
        mode,
        enabled,
        priority,
        timeout_ms,
        fail_policy,
        action_json,
        created_at,
        updated_at
      ) VALUES (
        'hook_malformed',
        'workspace-1',
        'Malformed',
        'llm.request.before',
        'mutate',
        1,
        100,
        5000,
        'open',
        '[]',
        '2026-03-24T10:00:00.000Z',
        '2026-03-24T10:00:00.000Z'
      )
    `,
    ).run();

    assert.throws(
      () => repo.get("workspace-1", "hook_malformed"),
      (error: unknown) => error instanceof ValidationError && /invalid action config/.test(error.message),
    );
  });
});
