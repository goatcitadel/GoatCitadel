import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createSqliteAsyncStorage } from "./async-storage.js";
import { Storage } from "./index.js";
import { TempSqliteFiles } from "./temp-sqlite.test-support.js";
import type { RecordTriggerDeliveryResult } from "./trigger-repo.js";
import { delivery, trigger } from "./trigger-test-fixtures.js";

function storageFixture(t: TestContext) {
  const files = new TempSqliteFiles();
  t.after(() => files.cleanup());
  const dbPath = files.path("gc-trigger-repo");
  const root = path.dirname(dbPath);
  const open = () =>
    createSqliteAsyncStorage(
      files.track(
        new Storage({
          dbPath,
          transcriptsDir: root,
          auditDir: root,
        }),
      ),
    );
  return { dbPath, root, open };
}

test("SQLite trigger settings round-trip and updates are revision and workspace fenced", async (t) => {
  const db = storageFixture(t).open();
  const a = await db.triggers.create(trigger);
  const gmail = { ...trigger, triggerId: "gmail", kind: "gmail" as const, secretRef: null, includeFields: undefined };
  const b = await db.triggers.create(gmail);
  await db.triggers.create({ ...gmail, triggerId: "other", workspaceId: "workspace-b" });
  assert.deepEqual(a, { ...trigger, revision: 1 });
  assert.deepEqual(b, {
    triggerId: "gmail",
    workspaceId: trigger.workspaceId,
    kind: "gmail",
    enabled: true,
    secretRef: null,
    jobId: trigger.jobId,
    maxPerMinute: 5,
    dailyRunCap: 20,
    revision: 1,
    createdBy: trigger.createdBy,
    createdAt: trigger.createdAt,
  });
  assert.deepEqual(await db.triggers.list("workspace-a"), [b, a]);
  assert.equal(await db.triggers.get({ ...trigger, workspaceId: "workspace-b" }), undefined);
  const update = { ...trigger, enabled: false, dailyRunCap: 7, includeFields: ["subject"] };
  assert.equal(await db.triggers.update({ ...trigger, workspaceId: "workspace-b" }, 1, update), undefined);
  assert.deepEqual(await db.triggers.update(trigger, 1, update), { ...update, revision: 2 });
  assert.equal(await db.triggers.update(trigger, 1, trigger), undefined);
  await assert.rejects(db.triggers.create({ ...trigger, triggerId: "invalid", secretRef: "raw-secret" }), /keychain/);
  await assert.rejects(db.triggers.create({ ...gmail, triggerId: "invalid", maxPerMinute: 0 }), /maxPerMinute/);
  await db.close();
});

test("SQLite deduplicates across reopen without changing or leaking the first receipt", async (t) => {
  const fixture = storageFixture(t);
  let db = fixture.open();
  await db.triggers.create(trigger);
  const other = { ...trigger, triggerId: "trigger-b", workspaceId: "workspace-b" };
  await db.triggers.create(other);
  assert.deepEqual(await db.triggers.recordDelivery({ ...delivery, workspaceId: other.workspaceId }), {
    outcome: "not_found",
  });
  const { workspaceId: _scope, ...receipt } = delivery;
  assert.deepEqual(await db.triggers.recordDelivery(delivery), { outcome: "inserted", delivery: receipt });
  await db.close();
  db = fixture.open();
  assert.deepEqual(
    await db.triggers.recordDelivery({
      ...delivery,
      deliveryId: "replay",
      receivedAt: "2026-12-06T19:01:00.000Z",
      outcome: "accepted",
      reason: "different",
    }),
    { outcome: "duplicate", delivery: receipt },
  );
  assert.deepEqual(await db.triggers.listRecentDeliveries(trigger, 5), [receipt]);
  assert.deepEqual(await db.triggers.listRecentDeliveries({ ...trigger, workspaceId: other.workspaceId }, 5), []);
  assert.deepEqual(await db.triggers.recordDelivery({ ...delivery, triggerId: "absent" }), { outcome: "not_found" });
  await assert.rejects(db.triggers.recordDelivery({ ...delivery, eventId: "different" }), /unique/i);
  await assert.rejects(db.triggers.recordDelivery({ ...delivery, eventId: " " }), /eventId/);
  await assert.rejects(db.triggers.recordDelivery({ ...delivery, receivedAt: "yesterday" }), /receivedAt/);
  const second = { ...delivery, deliveryId: "delivery-b", eventId: "EVENT-17" };
  assert.equal((await db.triggers.recordDelivery(second)).outcome, "inserted");
  assert.equal(
    (await db.triggers.recordDelivery({ ...delivery, ...other, deliveryId: "delivery-c" })).outcome,
    "inserted",
  );
  assert.deepEqual(
    (await db.triggers.listRecentDeliveries(trigger, 0)).map((row) => row.deliveryId),
    ["delivery-b"],
  );
  assert.deepEqual(
    (await db.triggers.listRecentDeliveries(trigger, 1000)).map((row) => row.deliveryId),
    ["delivery-b", "delivery-a"],
  );
  await db.close();
});

test("two independent SQLite writers return the same canonical delivery", { timeout: 60_000 }, async (t) => {
  const children: ReturnType<typeof spawn>[] = [];
  const exits: Promise<unknown[]>[] = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(exits);
  });
  const { dbPath, root, open } = storageFixture(t);
  const db = open();
  await db.triggers.create(trigger);
  const extension = path.extname(fileURLToPath(import.meta.url));
  const entry = fileURLToPath(new URL("./trigger-sqlite.test-worker" + extension, import.meta.url));
  const loader = extension === ".ts" ? ["--import", "tsx"] : [];
  for (const id of ["race-a", "race-b"]) {
    const child = spawn(process.execPath, [...loader, entry, dbPath, root, id], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
    });
    children.push(child);
    exits.push(once(child, "exit"));
  }
  const untilMessage = (index: number) =>
    Promise.race([
      once(children[index]!, "message").then(([message]) => message),
      exits[index]!.then(([code, signal]) => {
        throw new Error(`Trigger writer exited: ${code ?? signal}`);
      }),
    ]);
  assert.deepEqual(await Promise.all(children.map((_child, index) => untilMessage(index))), ["ready", "ready"]);
  const replies = children.map((_child, index) => untilMessage(index));
  for (const child of children) child.send("go");
  const messages: Array<{ result?: RecordTriggerDeliveryResult; error?: string }> = await Promise.all(replies);
  const results = messages.map(({ result, error }) => {
    assert.ok(result, error);
    assert.ok(result.outcome !== "not_found");
    return result;
  });
  assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ["duplicate", "inserted"]);
  assert.deepEqual(results[0]?.delivery, results[1]?.delivery);
  assert.deepEqual(await db.triggers.listRecentDeliveries(trigger, 5), [results[0]?.delivery]);
  assert.deepEqual(await Promise.all(exits), [
    [0, null],
    [0, null],
  ]);
  await db.close();
});
