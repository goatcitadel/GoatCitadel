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
  async function install(sequence) {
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
      installedAt: new Date(Date.UTC(2026, 11, sequence)).toISOString(),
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

test("retention refuses to overwrite a setup for an existing build with different bytes", async (t) => {
  const { install, installRoot, installer, store } = await fixture(t);
  const build = await install(1);
  await writeFile(installer, "unrecognized setup bytes");
  await assert.rejects(retainWindowsInstaller({ installRoot, installer }), /does not match/);
  assert.equal(await readFile(path.join(store, build, "installer.exe"), "utf8"), "installer bytes 1");
});
