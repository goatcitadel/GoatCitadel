import assert from "node:assert/strict";
import { mkdtemp, readFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { retainWindowsInstaller } from "./lib/windows-retain-installer.mjs";

async function fixture(t) {
  const installRoot = await mkdtemp(path.join(os.tmpdir(), "gc-retained-setup-"));
  t.after(() => rm(installRoot, { recursive: true, force: true }));
  const app = path.join(installRoot, "app");
  await mkdir(app);
  const installer = path.join(installRoot, "test-setup.exe");
  const store = path.join(installRoot, "runtime", "updates", "installed");
  async function install(sequence, day = sequence, hasPrevious = false) {
    const version = ["1.0", sequence].join(".");
    const sourceCommit = String(sequence).repeat(40);
    await writeFile(
      path.join(app, "release-manifest.json"),
      JSON.stringify({ version, sourceCommit, target: "windows-x64" }),
    );
    await writeFile(installer, "installer bytes " + sequence);
    await retainWindowsInstaller({
      installRoot,
      installer,
      installedAt: new Date(Date.UTC(2026, 11, day)).toISOString(),
      hasPrevious,
    });
    return [version, sourceCommit].join("-");
  }
  return { install, installRoot, installer, store };
}

test("installer retention keeps current plus two previous builds", async (t) => {
  const { install, store } = await fixture(t);
  await install(1);
  await mkdir(path.join(store, "foreign"));
  const retained = [await install(2), await install(3), await install(4)];
  assert.deepEqual((await readdir(store)).sort(), [...retained, "foreign"].sort());
  const record = JSON.parse(await readFile(path.join(store, retained[2], "evidence.json"), "utf8"));
  assert.match(record.installerSha256, /^[a-f0-9]{64}$/);
  assert.equal(record.build, retained[2]);
  assert.equal(await readFile(path.join(store, retained[2], "installer.exe"), "utf8"), "installer bytes 4");
});

test("a verified reinstall refreshes recency without changing installer evidence", async (t) => {
  const { install, store } = await fixture(t);
  const first = await install(1);
  const evidence = path.join(store, first, "evidence.json");
  const original = JSON.parse(await readFile(evidence, "utf8"));
  await install(2);
  const third = await install(3);
  await install(1, 4);
  assert.deepEqual(JSON.parse(await readFile(evidence, "utf8")), {
    ...original,
    installedAt: new Date(Date.UTC(2026, 11, 4)).toISOString(),
  });
  const fourth = await install(4, 5);
  assert.deepEqual((await readdir(store)).sort(), [first, third, fourth]);
});

test("protects the actual predecessor after rollback via an older Setup with stale timestamps", async (t) => {
  const { install, installRoot, store } = await fixture(t);
  const first = await install(1);
  const previous = path.join(installRoot, ".goatcitadel-install-backup", "app");
  await mkdir(previous, { recursive: true });
  const manifest = await readFile(path.join(installRoot, "app", "release-manifest.json"));
  await install(2);
  const third = await install(3);
  await writeFile(path.join(previous, "release-manifest.json"), manifest);
  const fourth = await install(4, 5, true);
  assert.deepEqual((await readdir(store)).sort(), [first, third, fourth]);
});

test("missing outgoing identity skips pruning after commit", async (t) => {
  const { install, store } = await fixture(t);
  await install(1);
  await install(2);
  await install(3);
  await assert.rejects(install(4, 5, true), /ENOENT|previous|outgoing/);
  assert.equal((await readdir(store)).length, 4);
});

test("retention refuses to overwrite a setup for an existing build with different bytes", async (t) => {
  const { install, installRoot, installer, store } = await fixture(t);
  const build = await install(1);
  await writeFile(installer, "unrecognized setup bytes");
  await assert.rejects(retainWindowsInstaller({ installRoot, installer }), /does not match/);
  assert.equal(await readFile(path.join(store, build, "installer.exe"), "utf8"), "installer bytes 1");
});

test("a reinstall cannot refresh recency for damaged retained release evidence", async (t) => {
  const { install, installRoot, store } = await fixture(t);
  const sidecars = path.join(installRoot, "app", "release-evidence");
  await mkdir(sidecars);
  await writeFile(path.join(sidecars, "release-certificate.json"), "fixture certificate");
  await writeFile(path.join(sidecars, "release-certificate.sigstore.json"), "fixture proof");
  const first = await install(1);
  const folder = path.join(store, first);
  const before = await readFile(path.join(folder, "evidence.json"), "utf8");
  await writeFile(path.join(folder, "release-evidence", "release-certificate.json"), "changed");
  await assert.rejects(install(1, 4), /release evidence/);
  assert.equal(await readFile(path.join(folder, "evidence.json"), "utf8"), before);
});

test("detached evidence is retained in Setup's existing adjacent layout", async (t) => {
  const { install, installRoot, store } = await fixture(t);
  const sidecars = path.join(installRoot, "app", "release-evidence");
  await mkdir(sidecars);
  await writeFile(path.join(sidecars, "release-certificate.json"), "fixture certificate");
  await writeFile(path.join(sidecars, "release-certificate.sigstore.json"), "fixture proof");
  const build = await install(1);
  const root = path.join(store, build);
  assert.equal(
    await readFile(path.join(root, "release-evidence", "release-certificate.json"), "utf8"),
    "fixture certificate",
  );
  assert.equal(
    await readFile(path.join(root, "release-evidence", "release-certificate.sigstore.json"), "utf8"),
    "fixture proof",
  );
  const record = JSON.parse(await readFile(path.join(root, "evidence.json"), "utf8"));
  assert.match(record.detachedEvidence["release-certificate.json"], /^[a-f0-9]{64}$/);
  assert.match(record.detachedEvidence["release-certificate.sigstore.json"], /^[a-f0-9]{64}$/);
});
