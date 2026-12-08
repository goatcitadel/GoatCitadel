import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolGrantRepository } from "./tool-grant-repo.js";
import type { DbStatement } from "./db.js";
import { createDatabase } from "./sqlite.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";

const tempDbs = new TempSqliteFiles();

afterEach(() => tempDbs.cleanup());

function createRepo(): ToolGrantRepository {
  const dbPath = tempDbs.path("goatcitadel-tool-grants");
  const db = tempDbs.open({ dbPath });
  return new ToolGrantRepository(db);
}

function createRepoAtPath(dbPath: string): ToolGrantRepository {
  return new ToolGrantRepository(tempDbs.open({ dbPath }));
}

describe("ToolGrantRepository", () => {
  it("fails closed when stored constraints cannot be decoded", () => {
    const db = tempDbs.open({ dbPath: tempDbs.path("goatcitadel-tool-grants") });
    const repo = new ToolGrantRepository(db);
    const grant = repo.create({
      toolPattern: "http.get",
      decision: "allow",
      scope: "session",
      scopeRef: "session-1",
      createdBy: "operator",
      constraints: { allowedHosts: ["docs.example.com"] },
    });
    assert.deepEqual(repo.findActive(grant.grantId)?.constraints, grant.constraints);

    const update = db.prepare("UPDATE tool_grants SET constraints_json = ? WHERE grant_id = ?");
    for (const invalid of ["", "{", "null", "[]", '{"allowedHosts":true}', '{"allowedHost":["docs.example.com"]}']) {
      update.run(invalid, grant.grantId);
      assert.throws(() => repo.get(grant.grantId), /Invalid stored tool grant constraints/);
      assert.throws(() => repo.findActive(grant.grantId), /Invalid stored tool grant constraints/);
      assert.throws(() => repo.listActive("session", "session-1"), /Invalid stored tool grant constraints/);
    }
  });

  it("creates scoped grants with defaults and lists them back", () => {
    const repo = createRepo();

    const grant = repo.create(
      {
        toolPattern: "shell.*",
        decision: "allow",
        scope: "session",
        scopeRef: "sess-1",
        createdBy: "operator",
      },
      "2026-03-05T10:00:00.000Z",
    );

    assert.equal(grant.scopeRef, "sess-1");
    assert.equal(grant.grantType, "persistent");
    assert.equal(repo.list("session", "sess-1").length, 1);
  });

  it("rolls back the inserted grant when its readback fails", () => {
    const repo = createRepo();
    const internal = repo as unknown as {
      getStmt: { get: (...args: unknown[]) => unknown };
    };
    internal.getStmt = {
      get: () => {
        throw new Error("grant readback unavailable");
      },
    };

    assert.throws(
      () =>
        repo.create({
          toolPattern: "browser.*",
          decision: "allow",
          scope: "global",
          createdBy: "operator",
        }),
      /grant readback unavailable/,
    );
    assert.equal(repo.list().length, 0);
  });

  it("lists all active scoped grants for policy decisions without the UI list cap", () => {
    const repo = createRepo();

    const deny = repo.create(
      {
        toolPattern: "shell.exec",
        decision: "deny",
        scope: "session",
        scopeRef: "sess-1",
        createdBy: "operator",
      },
      "2026-03-05T10:00:00.000Z",
    );
    for (let index = 0; index < 501; index += 1) {
      repo.create(
        {
          toolPattern: "shell.exec",
          decision: "allow",
          scope: "session",
          scopeRef: "sess-1",
          createdBy: "operator",
        },
        new Date(Date.UTC(2026, 2, 5, 10, 0, index + 1)).toISOString(),
      );
    }

    assert.equal(
      repo.list("session", "sess-1", 500).some((grant) => grant.grantId === deny.grantId),
      false,
    );
    assert.equal(
      repo.listActive("session", "sess-1").some((grant) => grant.grantId === deny.grantId),
      true,
    );
  });

  it("supports one-time grants and revocation", () => {
    const repo = createRepo();

    const grant = repo.create(
      {
        toolPattern: "browser.interact",
        decision: "allow",
        scope: "global",
        grantType: "one_time",
        createdBy: "operator",
      },
      "2026-03-05T10:00:00.000Z",
    );

    assert.equal(grant.usesRemaining, 1);
    assert.equal(repo.consumeOne(grant.grantId), true);
    assert.equal(repo.get(grant.grantId).usesRemaining, 0);
    assert.equal(repo.consumeOne(grant.grantId), false);
    assert.equal(repo.revoke(grant.grantId, "2026-03-05T10:05:00.000Z", "operator-1"), true);
    assert.equal(repo.get(grant.grantId).revokedAt, "2026-03-05T10:05:00.000Z");
    assert.equal(repo.get(grant.grantId).revokedBy, "operator-1");
  });

  it("excludes revoked and exhausted one-time grants from active discovery", () => {
    const repo = createRepo();
    const scopeRef = "session-active-lifecycle";
    const revoked = repo.create({
      toolPattern: "http.post",
      decision: "allow",
      scope: "session",
      scopeRef,
      createdBy: "operator",
    });
    const exhausted = repo.create({
      toolPattern: "channel.send",
      decision: "allow",
      scope: "session",
      scopeRef,
      grantType: "one_time",
      createdBy: "operator",
    });

    const activeBefore = new Set(repo.listActive("session", scopeRef).map((grant) => grant.grantId));
    assert.equal(activeBefore.has(revoked.grantId), true);
    assert.equal(activeBefore.has(exhausted.grantId), true);

    assert.equal(repo.revoke(revoked.grantId, new Date().toISOString(), "operator"), true);
    assert.equal(repo.consumeOne(exhausted.grantId), true);
    assert.equal(repo.get(exhausted.grantId).usesRemaining, 0);

    const rawIds = new Set(repo.list("session", scopeRef).map((grant) => grant.grantId));
    assert.equal(rawIds.has(revoked.grantId), true);
    assert.equal(rawIds.has(exhausted.grantId), true);
    const activeAfter = new Set(repo.listActive("session", scopeRef).map((grant) => grant.grantId));
    assert.equal(activeAfter.has(revoked.grantId), false);
    assert.equal(activeAfter.has(exhausted.grantId), false);
  });

  it("atomically rejects revoked, expired, and deny grants for every lifetime", () => {
    const repo = createRepo();
    const now = Date.now();
    const persistent = repo.create({
      toolPattern: "channel.send",
      decision: "allow",
      scope: "global",
      createdBy: "operator",
    });
    const activeTtl = repo.create(
      {
        toolPattern: "http.post",
        decision: "allow",
        scope: "global",
        grantType: "ttl",
        expiresAt: new Date(now + 60_000).toISOString(),
        createdBy: "operator",
      },
      new Date(now).toISOString(),
    );
    const expiredTtl = repo.create(
      {
        toolPattern: "webhook.send",
        decision: "allow",
        scope: "global",
        grantType: "ttl",
        expiresAt: new Date(now + 120_000).toISOString(),
        createdBy: "operator",
      },
      new Date(now).toISOString(),
    );
    const db = (repo as unknown as { db: ReturnType<typeof createDatabase> }).db;
    db.prepare("UPDATE tool_grants SET expires_at = ? WHERE grant_id = ?").run(
      new Date(now - 60_000).toISOString(),
      expiredTtl.grantId,
    );
    const deny = repo.create({
      toolPattern: "shell.exec",
      decision: "deny",
      scope: "global",
      createdBy: "operator",
    });

    assert.equal(repo.consumeOne(persistent.grantId), true);
    assert.equal(repo.consumeOne(activeTtl.grantId), true);
    assert.equal(repo.consumeOne(expiredTtl.grantId), false);
    assert.equal(repo.consumeOne(deny.grantId), false);
    assert.equal(repo.revoke(persistent.grantId, new Date().toISOString(), "operator"), true);
    assert.equal(repo.consumeOne(persistent.grantId), false);
  });

  it("uses database time for active grant discovery regardless of caller-clock skew", () => {
    const repo = createRepo();
    const databaseNow = Date.now();
    const active = repo.create(
      {
        toolPattern: "http.get",
        decision: "allow",
        scope: "workspace",
        scopeRef: "workspace-1",
        grantType: "ttl",
        expiresAt: new Date(databaseNow + 60_000).toISOString(),
        createdBy: "operator",
      },
      new Date(databaseNow).toISOString(),
    );
    const expired = repo.create(
      {
        toolPattern: "http.post",
        decision: "allow",
        scope: "workspace",
        scopeRef: "workspace-1",
        grantType: "ttl",
        expiresAt: new Date(databaseNow + 180_000).toISOString(),
        createdBy: "operator",
      },
      new Date(databaseNow).toISOString(),
    );
    const malformed = repo.create(
      {
        toolPattern: "webhook.send",
        decision: "allow",
        scope: "workspace",
        scopeRef: "workspace-1",
        grantType: "ttl",
        expiresAt: new Date(databaseNow + 120_000).toISOString(),
        createdBy: "operator",
      },
      new Date(databaseNow).toISOString(),
    );
    const emptyExpiry = repo.create(
      {
        toolPattern: "channel.send",
        decision: "allow",
        scope: "workspace",
        scopeRef: "workspace-1",
        grantType: "ttl",
        expiresAt: new Date(databaseNow + 120_000).toISOString(),
        createdBy: "operator",
      },
      new Date(databaseNow).toISOString(),
    );
    const db = (repo as unknown as { db: ReturnType<typeof createDatabase> }).db;
    db.prepare("UPDATE tool_grants SET expires_at = ? WHERE grant_id = ?").run(
      new Date(databaseNow - 60_000).toISOString(),
      expired.grantId,
    );
    db.prepare("UPDATE tool_grants SET expires_at = 'not-a-timestamp' WHERE grant_id = ?").run(malformed.grantId);
    db.prepare("UPDATE tool_grants SET expires_at = '' WHERE grant_id = ?").run(emptyExpiry.grantId);

    for (const skewedCallerNow of ["1900-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"]) {
      const ids = new Set(repo.listActive("workspace", "workspace-1", skewedCallerNow).map((grant) => grant.grantId));
      assert.equal(ids.has(active.grantId), true);
      assert.equal(ids.has(expired.grantId), false);
      assert.equal(ids.has(malformed.grantId), false);
      assert.equal(ids.has(emptyExpiry.grantId), false);
    }
  });

  it("issues fixed-duration TTL grants from database time under fast and slow host clocks", ({ mock }) => {
    const repo = createRepo();
    const originalDateNow = Date.now;
    mock.timers.enable({ apis: ["Date"] });

    for (const skewedNow of [0, Date.parse("2099-01-01T00:00:00.000Z")]) {
      mock.timers.setTime(skewedNow);
      assert.equal(new Date().getTime(), skewedNow);
      const grant = repo.createTtlForDuration(
        {
          toolPattern: `internal.${skewedNow}`,
          decision: "allow",
          scope: "global",
          createdBy: "system",
        },
        5 * 60_000,
      );
      assert.equal(Date.parse(grant.expiresAt!) - Date.parse(grant.createdAt), 5 * 60_000);
      assert.ok(Math.abs(Date.parse(grant.createdAt) - originalDateNow()) < 5_000);
    }
  });

  it("keeps the source approval and argument binding", () => {
    const repo = createRepo();
    const input = { toolPattern: "tests.run", decision: "allow", scope: "session", scopeRef: "s" } as const;
    const bound = repo.createTtlForDuration(
      { ...input, createdBy: "operator", sourceApprovalId: "approval-1", argsSha256: "a".repeat(64) },
      60_000,
    );
    assert.equal(repo.get(bound.grantId).sourceApprovalId, "approval-1");
    assert.equal(repo.get(bound.grantId).argsSha256, "a".repeat(64));
    const manual = repo.create({ ...input, createdBy: "operator" });
    assert.equal(manual.sourceApprovalId, undefined);
    assert.equal(manual.argsSha256, undefined);
  });

  it("locks and lists every active grant in the scope, however many there are", () => {
    const repo = createRepo();
    const input = { toolPattern: "http.get", decision: "allow", scope: "workspace", createdBy: "operator" } as const;
    const oldest = repo.create({ ...input, scopeRef: "default" }, "2026-01-01T00:00:00.000Z");
    for (let index = 0; index < 500; index += 1) repo.create({ ...input, scopeRef: "default" });
    repo.create({ ...input, scopeRef: "other" });

    const active = repo.lockActiveForReplacement("workspace", " default ");
    assert.equal(active.length, 501);
    assert.ok(active.some(({ grantId }) => grantId === oldest.grantId));
    const global = repo.create({ ...input, scope: "global", scopeRef: "custom" });
    assert.deepEqual(repo.lockActiveForReplacement("global", "another value"), [global]);
  });

  it("grant records lastUsedAt and useCount", () => {
    const repo = createRepo();
    const grant = repo.create({ toolPattern: "fs.read", decision: "allow", scope: "global", createdBy: "operator" });
    assert.equal(grant.useCount, 0);
    assert.equal(grant.lastUsedAt, undefined);
    assert.equal(repo.consumeOne(grant.grantId), true);
    assert.equal(repo.consumeOne(grant.grantId), true);
    const used = repo.get(grant.grantId);
    assert.equal(used.useCount, 2);
    assert.ok(Math.abs(Date.parse(used.lastUsedAt ?? "") - Date.now()) < 60_000);
  });

  it("a revoked grant records no use", () => {
    const repo = createRepo();
    const grant = repo.create({ toolPattern: "fs.read", decision: "allow", scope: "global", createdBy: "operator" });
    repo.revoke(grant.grantId, undefined, "operator");
    assert.equal(repo.consumeOne(grant.grantId), false);
    assert.equal(repo.get(grant.grantId).useCount, 0);
    assert.equal(repo.get(grant.grantId).lastUsedAt, undefined);
  });

  it("upgraded database gains the remembered-grant columns", () => {
    const dbPath = tempDbs.path("goatcitadel-tool-grants-upgrade");
    const previous = tempDbs.open({ dbPath });
    const grant = new ToolGrantRepository(previous).create({
      toolPattern: "fs.read",
      decision: "allow",
      scope: "global",
      createdBy: "operator",
    });
    for (const column of ["source_approval_id", "args_sha256", "last_used_at", "use_count"]) {
      previous.exec(`ALTER TABLE tool_grants DROP COLUMN ${column}`);
    }
    previous.exec("DELETE FROM schema_migrations WHERE version = 294");
    previous.close();
    const repo = createRepoAtPath(dbPath);
    assert.equal(repo.get(grant.grantId).useCount, 0);
    assert.equal(repo.consumeOne(grant.grantId), true);
    assert.equal(repo.get(grant.grantId).useCount, 1);
  });

  it("rechecks revocation in the consume UPDATE after a stale read", () => {
    const dbPath = tempDbs.path("goatcitadel-tool-grants-race");
    const consumer = createRepoAtPath(dbPath);
    const revoker = createRepoAtPath(dbPath);
    const grant = consumer.create({
      toolPattern: "channel.send",
      decision: "allow",
      scope: "global",
      createdBy: "operator",
    });
    const readGrant = consumer.get.bind(consumer);
    consumer.get = (grantId: string) => {
      const stale = readGrant(grantId);
      assert.equal(revoker.revoke(grantId, new Date().toISOString(), "operator-race"), true);
      return stale;
    };

    assert.equal(consumer.consumeOne(grant.grantId), false);
    assert.equal(readGrant(grant.grantId).revokedBy, "operator-race");
  });

  it("enforces grant lifetime semantics at the repository boundary", () => {
    const repo = createRepo();
    const databaseNow = Date.now();
    const expiresAt = new Date(databaseNow + 5 * 60_000).toISOString();
    const createdAt = new Date(databaseNow).toISOString();

    const ttlGrant = repo.create(
      {
        toolPattern: "browser.search",
        decision: "allow",
        scope: "global",
        grantType: "ttl",
        expiresAt,
        createdBy: "operator",
      },
      createdAt,
    );

    assert.equal(ttlGrant.expiresAt, expiresAt);
    assert.equal(ttlGrant.usesRemaining, undefined);
    assert.throws(
      () =>
        repo.create({
          toolPattern: "browser.search",
          decision: "allow",
          scope: "global",
          grantType: "ttl",
          createdBy: "operator",
        }),
      /ttl grants require expiresAt/,
    );
    assert.throws(
      () =>
        repo.create(
          {
            toolPattern: "browser.search",
            decision: "allow",
            scope: "global",
            grantType: "ttl",
            expiresAt: new Date(databaseNow - 60_000).toISOString(),
            createdBy: "operator",
          },
          new Date(databaseNow - 120_000).toISOString(),
        ),
      /database clock/,
    );
    assert.throws(
      () =>
        repo.create({
          toolPattern: "browser.interact",
          decision: "allow",
          scope: "global",
          grantType: "one_time",
          usesRemaining: 2,
          createdBy: "operator",
        }),
      /exactly one/,
    );
    assert.throws(
      () =>
        repo.create({
          toolPattern: "shell.exec",
          decision: "deny",
          scope: "global",
          grantType: "one_time",
          createdBy: "operator",
        }),
      /one_time grants can only be allow grants/,
    );
    assert.throws(
      () =>
        repo.create({
          toolPattern: "shell.exec",
          decision: "allow",
          scope: "global",
          grantType: "persistent",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdBy: "operator",
        }),
      /persistent grants cannot set expiresAt/,
    );
  });

  it("requires scopeRef for non-global grants", () => {
    const repo = createRepo();

    assert.throws(() => {
      repo.create({
        toolPattern: "shell.exec",
        decision: "allow",
        scope: "session",
        createdBy: "operator",
      });
    }, /scopeRef is required/);
  });

  it("round-trips read-only reference root constraints", () => {
    const repo = createRepo();

    const grant = repo.create(
      {
        toolPattern: "fs.read",
        decision: "allow",
        scope: "session",
        scopeRef: "sess-1",
        createdBy: "operator",
        constraints: {
          referenceRoots: [
            {
              label: "claude-code-reference",
              rootPath: "F:\\code\\claude-code",
              access: "read_only",
            },
          ],
        },
      },
      "2026-04-04T10:00:00.000Z",
    );

    assert.deepEqual(grant.constraints?.referenceRoots, [
      {
        label: "claude-code-reference",
        rootPath: "F:\\code\\claude-code",
        access: "read_only",
      },
    ]);
  });

  it("reports missing and malformed grant rows", () => {
    const repo = createRepo();

    assert.throws(() => repo.get("missing-grant"), /Tool grant missing-grant not found/);
    assert.equal(repo.revoke("missing-grant", "2026-03-05T10:05:00.000Z", "operator-1"), false);

    const internal = repo as unknown as {
      getStmt: { get: (...args: unknown[]) => unknown };
      db: ReturnType<typeof createDatabase>;
    };
    internal.getStmt = { get: () => ({ grant_id: "bad" }) };
    assert.throws(() => repo.get("bad-grant"), /Unexpected tool_grants row shape/);

    const originalPrepare = internal.db.prepare.bind(internal.db);
    internal.db.prepare = (sql: string): DbStatement => {
      if (sql.includes("FROM tool_grants")) {
        return {
          run: () => ({ changes: 0 }),
          get: () => undefined,
          all: <T = unknown>() => [null] as T[],
        };
      }
      return originalPrepare(sql);
    };
    assert.throws(() => repo.list(), /Unexpected tool_grants row shape/);
  });
});
