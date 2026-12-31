import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  armWindowsRollback,
  completeWindowsRollback,
  listWindowsRollback,
  prepareWindowsRollback,
  readRollbackBuild,
  readRollbackJournal,
  validateWindowsSetup,
  compareRollbackVersions,
} from "./windows-rollback.mjs";

async function fixture(t, { version = "0.9.11", rollbackProtocol = 1, installerBytes } = {}) {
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
  const bytes = installerBytes ?? "retained installer fixture";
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

async function arm(f, dispatch) {
  const prepared = await prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify);
  await armWindowsRollback(f.root, f.pairs, prepared.handoff, verify, dispatch);
}

test("preparation leaves startup and normal upgrades available until the handoff", async (t) => {
  const f = await fixture(t);
  const prepared = await prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify);
  assert.equal(prepared.installer, f.installer);
  assert.equal(await readRollbackJournal(f.root), null);
  await validateWindowsSetup(f.root, path.join(f.root, "app"), f.installer, false);
  await assert.rejects(validateWindowsSetup(f.root, f.staged, f.installer, true), /pending reviewed/);
});

test("arming rechecks the source, installer, database and reviewed backup under the lock", async (t) => {
  const f = await fixture(t);
  const { handoff } = await prepareWindowsRollback(f.root, f.active, f.pairs, f.request, verify);
  const changed = () => ({ manifestSha256: "b".repeat(64) });
  await assert.rejects(armWindowsRollback(f.root, f.pairs, handoff, changed), /changed/);
  await assert.rejects(
    armWindowsRollback(f.root, { ...f.pairs, databaseDriver: "postgres" }, handoff, verify),
    /No verified backup/,
  );
  const original = await readFile(f.installer);
  await writeFile(f.installer, "changed");
  await assert.rejects(armWindowsRollback(f.root, f.pairs, handoff, verify), /installer hash/);
  await writeFile(f.installer, original);
  await writeFile(
    path.join(f.root, "app", "release-manifest.json"),
    JSON.stringify({
      ...f.active,
      sourceCommit: "b".repeat(40),
    }),
  );
  await assert.rejects(armWindowsRollback(f.root, f.pairs, handoff, verify), /changed/);
  assert.equal(await readRollbackJournal(f.root), null);
});

test("only an explicit failure to start Setup disarms a new journal", async (t) => {
  const f = await fixture(t);
  await arm(f, async () => {
    assert.deepEqual((await readRollbackJournal(f.root)).request, f.request);
    return "not-started";
  });
  assert.equal(await readRollbackJournal(f.root), null);
  await arm(f, () => "unknown");
  const pending = await readRollbackJournal(f.root);
  assert.ok(pending);
  await arm(f, () => "not-started");
  assert.deepEqual(await readRollbackJournal(f.root), pending);
  await assert.rejects(validateWindowsSetup(f.root, path.join(f.root, "app"), f.installer, false), /pending/);
});

test("a changed source or a lost dispatch reply keeps the startup hold", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    arm(f, () => {
      throw new Error("lost reply");
    }),
    /lost reply/,
  );
  assert.ok(await readRollbackJournal(f.root));
  const other = await fixture(t);
  await assert.rejects(
    arm(other, async () => {
      await writeFile(path.join(other.root, "app", "release-manifest.json"), JSON.stringify(other.target));
      return "not-started";
    }),
    /changed/,
  );
  assert.ok(await readRollbackJournal(other.root));
});

test("a different journal cannot be cleared by the original dispatch", async (t) => {
  const f = await fixture(t);
  const pending = path.join(f.root, "runtime", "updates", "rollback-pending.json");
  await assert.rejects(
    arm(f, async () => {
      const other = { ...(await readRollbackJournal(f.root)), attemptId: "another-attempt" };
      await writeFile(pending, JSON.stringify(other));
      return "not-started";
    }),
    /transaction changed/,
  );
  assert.equal((await readRollbackJournal(f.root)).attemptId, "another-attempt");
});

test("legacy pending journals are never removed by a failed retry", async (t) => {
  const f = await fixture(t);
  const journal = {
    schemaVersion: 1,
    sourceBuild: f.active.build,
    request: f.request,
    recoveryBackupName: (await listWindowsRollback(f.root, f.active, f.pairs))[0].recoveryBackupName,
    backupManifestSha256: manifestSha256,
  };
  await writeFile(path.join(f.root, "runtime", "updates", "rollback-pending.json"), JSON.stringify(journal));
  await arm(f, () => "not-started");
  assert.deepEqual(await readRollbackJournal(f.root), journal);
});

test(
  "the Windows helper distinguishes CreateProcess failure from a failed Setup",
  {
    skip: process.platform !== "win32",
  },
  async (t) => {
    const source = await readFile(
      new URL("../../apps/mission-control-windows/Services/DesktopUpdateHandoff.cs", import.meta.url),
      "utf8",
    );
    const script = source.split('private const string HelperScript = """')[1].split('"""')[0];
    const system = path.join(process.env.SystemRoot, "System32");
    const powershell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
    // Plain text can't start. The second fixture is a harmless process which rejects the Setup flags.
    for (const bytes of [undefined, await readFile(path.join(system, "where.exe"))]) {
      const f = await fixture(t, { installerBytes: bytes });
      const app = path.join(f.root, "app");
      const node = path.join(app, "runtime", "node");
      const launcher = path.join(app, "bin", "goatcitadel.mjs");
      const admin = path.join(app, "gateway", "dist");
      await mkdir(node, { recursive: true });
      await mkdir(path.dirname(launcher));
      await mkdir(admin, { recursive: true });
      await mkdir(path.join(app, "mission-control", "dist"), { recursive: true });
      await copyFile(process.execPath, path.join(node, "node.exe"));
      await writeFile(launcher, "import " + JSON.stringify(new URL("../../bin/goatcitadel.mjs", import.meta.url).href));
      await writeFile(path.join(app, "runtime", "ui-static-server.mjs"), "");
      await writeFile(path.join(admin, "main.js"), "");
      // Exercise the real launcher and profile lock. Supply a fixture instead of opening a user backup.
      await writeFile(
        path.join(admin, "admin-cli.js"),
        [
          "const action = process.argv[3];",
          'if (!["rollback-pairs", "rollback-verify"].includes(action)) process.exit(1);',
          'require("node:fs").appendFileSync("calls.txt", action + "\\n");',
          'console.log(JSON.stringify(action === "rollback-pairs" ? ' +
            JSON.stringify(f.pairs) +
            " : " +
            JSON.stringify({ manifestSha256 }) +
            "));",
        ].join("\n"),
      );
      const env = {
        ...process.env,
        GOATCITADEL_HOME: f.root,
        GOATCITADEL_APP_DIR: app,
        GOATCITADEL_DESKTOP_HOST: "1",
        GOATCITADEL_GATEWAY_URL: "",
        GOATCITADEL_MISSION_CONTROL_URL: "",
      };
      const prepared = spawnSync(
        process.execPath,
        [
          launcher,
          "desktop-rollback",
          "prepare",
          f.request.targetBuild,
          f.request.installerSha256,
          f.request.backupName,
        ],
        { cwd: f.root, env, windowsHide: true, encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(prepared.status, 0, prepared.error?.message ?? prepared.stderr);
      assert.equal(await readRollbackJournal(f.root), null);
      const { handoff } = JSON.parse(prepared.stdout);
      const result = spawnSync(
        powershell,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ],
        {
          cwd: f.root,
          windowsHide: true,
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...env,
            GOAT_UPDATE_ROOT: f.root,
            GOAT_UPDATE_INSTALLER: f.installer,
            GOAT_UPDATE_SHA256: f.request.installerSha256,
            GOAT_UPDATE_CERTIFICATE_SHA256: "",
            GOAT_UPDATE_PARENT: "2147483646",
            GOAT_UPDATE_ROLLBACK: "1",
            GOAT_UPDATE_HANDOFF: handoff,
          },
        },
      );
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      const checks = await readFile(path.join(app, "gateway", "calls.txt"), "utf8");
      assert.equal(checks, "rollback-pairs\nrollback-verify\n".repeat(2));
      const updates = path.join(f.root, "runtime", "updates");
      const log = (await readdir(updates)).find((name) => name.endsWith(".log"));
      assert.ok(log);
      const message = await readFile(path.join(updates, log), "utf8");
      assert.doesNotMatch(message, /Could not confirm the rollback interlock/);
      if (bytes) assert.match(message, /Setup exited with code/);
      assert.equal(Boolean(await readRollbackJournal(f.root)), Boolean(bytes));
      assert.equal(
        await readFile(path.join(f.root, "runtime", "updates", "last-install-result.txt"), "utf8"),
        "rollback-failed",
      );
    }
  },
);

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

test("ordinary Setup requires a newer version unless repairing the identical release", async (t) => {
  const f = await fixture(t, { version: "1.0.0" });
  const install = () => validateWindowsSetup(f.root, f.staged, f.installer, false);
  await assert.rejects(install(), /newer version/);
  const manifest = path.join(f.staged, "release-manifest.json");
  await copyFile(path.join(f.root, "app", "release-manifest.json"), manifest);
  await install();
  const original = JSON.parse(await readFile(manifest, "utf8"));
  await writeFile(manifest, JSON.stringify({ ...original, sourceModified: true }));
  await assert.rejects(install(), /newer version/);
  await writeFile(manifest, JSON.stringify({ ...original, version: "1.0.1-rc.7" }));
  await install();
  assert.ok(compareRollbackVersions("1.0.1-rc.8", "1.0.1-rc.7") > 0);
  assert.ok(compareRollbackVersions("1.0.1", "1.0.1-rc.8") > 0);
});

test("allows a same-version rollback only for a recorded predecessor with compatible Setup", async (t) => {
  const legacy = await fixture(t, { version: "1.0.0" });
  assert.deepEqual(await listWindowsRollback(legacy.root, legacy.active, legacy.pairs), []);
  const f = await fixture(t, { version: "1.0.0", rollbackProtocol: 2 });
  const unrelated = { ...f.pairs.backups[0], successorBuild: f.target.build };
  assert.deepEqual(await listWindowsRollback(f.root, f.active, { ...f.pairs, backups: [unrelated] }), []);
  assert.equal((await listWindowsRollback(f.root, f.active, f.pairs))[0].state, "ready");
  await arm(f);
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
  await arm(f);
  assert.deepEqual((await validateWindowsSetup(f.root, f.staged, f.installer, true)).request, f.request);
  await assert.rejects(
    validateWindowsSetup(f.root, f.staged, path.join(f.root, "another.exe"), true),
    /original retained/,
  );
});

test("records result after restore and keeps the interlock on failure", async (t) => {
  const f = await fixture(t);
  await arm(f);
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
