import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  completeWindowsRollback,
  listWindowsRollback,
  prepareWindowsRollback,
  readRollbackBuild,
  readRollbackJournal,
  validateWindowsSetup,
  compareRollbackVersions,
} from "./windows-rollback.mjs";

async function fixture(t, { version = "0.9.11", rollbackProtocol = 1 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "gc-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const currentApp = path.join(root, "app");
  const staged = path.join(root, "stage", "app");
  await mkdir(currentApp, { recursive: true });
  await mkdir(staged, { recursive: true });
  const writeBuild = async (dir, version, sourceCommit) => {
    await writeFile(
      path.join(dir, "release-manifest.json"),
      JSON.stringify({ version, sourceCommit, target: "windows-x64" }),
    );
    return readRollbackBuild(dir);
  };
  const active = await writeBuild(currentApp, "1.0.0", "c".repeat(40));
  const target = await writeBuild(staged, version, "a".repeat(40));
  const folder = path.join(root, "runtime", "updates", "installed", target.build);
  await mkdir(folder, { recursive: true });
  const installer = path.join(folder, "installer.exe");
  const bytes = "retained installer fixture";
  await writeFile(installer, bytes);
  const installerSha256 = createHash("sha256").update(bytes).digest("hex");
  const installedAt = "2026-12-01T08:00:00.000Z";
  const backupName = "pre-upgrade-test-0001";
  const request = { targetBuild: target.build, installerSha256, backupName };
  const pairs = {
    databaseDriver: "sqlite",
    backups: [{ targetBuild: target.build, successorBuild: active.build, backupName, restorePointAt: installedAt }],
  };
  await writeFile(
    path.join(folder, "evidence.json"),
    JSON.stringify({
      ...target,
      schemaVersion: 1,
      rollbackProtocol,
      installedAt,
      installerSha256,
      installerSizeBytes: bytes.length,
    }),
  );
  return { root, staged, active, target, request, pairs, installer };
}

const manifestSha256 = "a".repeat(64);
const verify = () => ({ manifestSha256 });

test("refuses when installer hash mismatches", async (t) => {
  const f = await fixture(t);
  await writeFile(f.installer, "unexpected bytes");
  await assert.rejects(prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify), /installer hash/);
  assert.equal(await readRollbackJournal(f.root), null);
});

test("refuses when no backup matches the target build", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    prepareWindowsRollback(f.root, f.active, { ...f.pairs, backups: [] }, f.request, verify),
    /No verified backup/,
  );
  assert.equal(await readRollbackJournal(f.root), null);
});

test("reports a missing retained installer as unavailable", async (t) => {
  const f = await fixture(t);
  await rm(f.installer);
  const [option] = await listWindowsRollback(f.root, f.active, f.pairs);
  assert.equal(option.state, "blocked");
  assert.match(option.reason, /installer is unavailable/);
});

test("allows a same-version rollback only for a recorded predecessor with compatible Setup", async (t) => {
  const legacy = await fixture(t, { version: "1.0.0" });
  assert.deepEqual(await listWindowsRollback(legacy.root, legacy.active, legacy.pairs), []);
  const f = await fixture(t, { version: "1.0.0", rollbackProtocol: 2 });
  const unrelated = { ...f.pairs.backups[0], successorBuild: f.target.build };
  assert.deepEqual(await listWindowsRollback(f.root, f.active, { ...f.pairs, backups: [unrelated] }), []);
  assert.equal((await listWindowsRollback(f.root, f.active, f.pairs))[0].state, "ready");
  await prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify);
  assert.deepEqual((await validateWindowsSetup(f.root, f.staged, f.installer, true)).request, f.request);
});

test("refuses a PostgreSQL rollback before arming the journal", async (t) => {
  const f = await fixture(t);
  const pairs = { ...f.pairs, databaseDriver: "postgres" };
  assert.match((await listWindowsRollback(f.root, f.active, pairs))[0].reason, /PostgreSQL/);
  await assert.rejects(prepareWindowsRollback(f.root, f.active, pairs, f.request, verify), /No verified backup/);
  assert.equal(await readRollbackJournal(f.root), null);
});

test("ordinary downgrade refuses and reviewed rollback requires the exact retained setup", async (t) => {
  const f = await fixture(t);
  await assert.rejects(validateWindowsSetup(f.root, f.staged, f.installer, false), /older installer/);
  await assert.rejects(validateWindowsSetup(f.root, f.staged, f.installer, true), /pending reviewed/);
  await prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify);
  assert.deepEqual((await validateWindowsSetup(f.root, f.staged, f.installer, true)).request, f.request);
  await assert.rejects(
    validateWindowsSetup(f.root, f.staged, path.join(f.root, "another.exe"), true),
    /original retained/,
  );
});

test("records result after restore and keeps the interlock on failure", async (t) => {
  const f = await fixture(t);
  await prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify);
  await assert.rejects(
    completeWindowsRollback(f.root, f.target, () => {
      throw new Error("restore failed");
    }),
    /restore failed/,
  );
  assert.deepEqual((await readRollbackJournal(f.root)).request, f.request);
  await completeWindowsRollback(f.root, f.target, (binding, digest) => {
    assert.deepEqual(binding, f.request);
    assert.equal(digest, manifestSha256);
  });
  const receipt = JSON.parse(
    await readFile(path.join(f.root, "runtime", "updates", "last-rollback-result.json"), "utf8"),
  );
  assert.equal(receipt.status, "restored");
  assert.equal(await readRollbackJournal(f.root), null);
});

test("compares numeric prereleases and keeps stable ahead of preview", () => {
  assert.ok(compareRollbackVersions("1.0.0-preview.10", "1.0.0-preview.2") > 0);
  assert.ok(compareRollbackVersions("1.0.0-rc.3", "1.0.0") < 0);
  assert.ok(compareRollbackVersions("1.0.0", "0.9.11") > 0);
});
