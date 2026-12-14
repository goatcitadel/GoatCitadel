import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLocalProfileStorage, stopInstalledNativePostgres } from "./installed-profile-windows.mjs";

test("a stop ignores external, SQLite and unmarked clusters and refuses a path outside the profile", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gc-native-stop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cluster = join(root, "data", "postgres");
  mkdirSync(cluster, { recursive: true });
  writeFileSync(join(cluster, "postmaster.pid"), "invalid");
  assert.doesNotThrow(() => stopInstalledNativePostgres(root, {}));
  writeFileSync(join(cluster, ".goatcitadel-native-bundled-postgres"), "native");
  assert.doesNotThrow(() => stopInstalledNativePostgres(root, { GOATCITADEL_POSTGRES_MODE: "managed" }));
  assert.doesNotThrow(() => stopInstalledNativePostgres(root, { GOATCITADEL_POSTGRES_MODE: "external" }));
  assert.doesNotThrow(() => stopInstalledNativePostgres(root, { GOATCITADEL_DATABASE_DRIVER: "sqlite" }));
  assert.throws(
    () => stopInstalledNativePostgres(root, { GOATCITADEL_BUNDLED_POSTGRES_DATA_DIR: "../outside" }),
    /inside/,
  );
});

test("a managed host and port override a stale native marker for shutdown and recovery", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gc-managed-stop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cluster = join(root, "data", "postgres");
  mkdirSync(cluster, { recursive: true });
  writeFileSync(join(cluster, ".goatcitadel-native-bundled-postgres"), "native");
  writeFileSync(join(cluster, "postmaster.pid"), "invalid");
  mkdirSync(join(root, "config"));
  const postgres = { mode: "managed", host: "localhost", port: 5432 };
  writeFileSync(join(root, "config", "goatcitadel.json"),
    JSON.stringify({ assistant: { database: { driver: "postgres", postgres } } }));
  assert.deepEqual(inspectLocalProfileStorage(root, root, {}, true), []);
  assert.doesNotThrow(() => stopInstalledNativePostgres(root, {}));
  assert.throws(() => inspectLocalProfileStorage(root, root, {}), /external PostgreSQL/);
  assert.deepEqual(inspectLocalProfileStorage(root, root, { GOATCITADEL_POSTGRES_MODE: "bundled" }, true), [cluster]);
});

const bin = process.env.GOAT_TEST_POSTGRES_BIN;
test(
  "release only the marked disposable native cluster",
  { skip: process.platform !== "win32" || !bin, timeout: 90000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "gc-native-pg-"));
    const cluster = join(root, "data", "postgres");
    const pidFile = join(cluster, "postmaster.pid");
    const run = (name, ...args) =>
      execFileSync(join(bin, name + ".exe"), ["-D", cluster, ...args], {
        windowsHide: true,
        timeout: 40000,
        stdio: "ignore",
      });
    const probe = createServer();
    await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    let pid;
    t.after(() => {
      if (pid && existsSync(pidFile) && readFileSync(pidFile, "utf8").split(/\s/)[0] === pid) {
        run("pg_ctl", "-m", "fast", "-w", "stop");
      }
      if (!existsSync(pidFile)) rmSync(root, { recursive: true, force: true });
    });
    run("initdb", "--no-sync", "--auth=reject", "--locale=C", "--encoding=UTF8");
    run("pg_ctl", "-l", join(root, "log"), "-o", "-h 127.0.0.1 -p " + port, "-w", "start");
    pid = readFileSync(pidFile, "utf8").split(/\s/)[0];
    assert.match(pid, /^\d+$/);
    stopInstalledNativePostgres(root, {});
    assert.equal(existsSync(pidFile), true);
    writeFileSync(join(cluster, ".goatcitadel-native-bundled-postgres"), "native");
    stopInstalledNativePostgres(root, { GOATCITADEL_POSTGRES_MODE: "managed" });
    assert.equal(existsSync(pidFile), true);
    stopInstalledNativePostgres(root, {
      GOATCITADEL_DATABASE_DRIVER: "postgres",
      GOATCITADEL_POSTGRES_MODE: "bundled",
    });
    assert.equal(existsSync(pidFile), false);
    stopInstalledNativePostgres(root, {});
  },
);
