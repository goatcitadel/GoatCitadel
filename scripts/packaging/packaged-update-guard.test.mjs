import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const launcherPath = path.join(repoRoot, "bin", "goatcitadel.mjs");

function writePackagedLayout(installRoot) {
  const appRoot = path.join(installRoot, "app");
  fs.mkdirSync(path.join(appRoot, "gateway", "dist"), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "mission-control", "dist"), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(appRoot, "release-manifest.json"), "{}\n", "utf8");
  fs.writeFileSync(path.join(appRoot, "gateway", "dist", "main.js"), "\n", "utf8");
  fs.writeFileSync(path.join(appRoot, "mission-control", "dist", "index.html"), "\n", "utf8");
  fs.writeFileSync(path.join(appRoot, "runtime", "ui-static-server.mjs"), "\n", "utf8");
}

test("packaged uninstall refuses the source-bootstrap remover and keeps the operator's data", () => {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-packaged-uninstall-"));
  const dataPath = path.join(installRoot, "runtime-root", "data", "index.db");

  try {
    writePackagedLayout(installRoot);
    fs.mkdirSync(path.dirname(dataPath), { recursive: true });
    fs.writeFileSync(dataPath, "conversations\n", "utf8");

    const result = spawnSync(process.execPath, [launcherPath, "uninstall", "--force", "--install-dir", installRoot], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /managed by the packaged installer/);
    assert.match(result.stderr, process.platform === "win32" ? /Installed apps/ : /Uninstall it by removing /);
    assert.match(result.stderr, /keeps your conversations, settings and workspaces/);
    assert.equal(fs.readFileSync(dataPath, "utf8"), "conversations\n");
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});

test("packaged admin runs the shipped Gateway admin script against the installed runtime root", () => {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-packaged-admin-"));

  try {
    writePackagedLayout(installRoot);
    // Stands in for app/gateway/dist/admin-cli.js: reports what it was started with.
    fs.writeFileSync(
      path.join(installRoot, "app", "gateway", "dist", "admin-cli.js"),
      "process.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), " +
        "root: process.env.GOATCITADEL_ROOT_DIR, app: process.env.GOATCITADEL_APP_DIR, " +
        "host: process.env.GATEWAY_HOST, port: process.env.GATEWAY_PORT, " +
        "programLookup: process.env.NoDefaultCurrentDirectoryInExePath }));\n",
      "utf8",
    );

    // Runtime commands find the install through GOATCITADEL_HOME; --install-dir is install-only.
    const result = spawnSync(process.execPath, [launcherPath, "admin", "backup", "verify", "--file", "a.backup"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        GOATCITADEL_HOME: installRoot,
        GOATCITADEL_APP_DIR: "",
        GOATCITADEL_GATEWAY_URL: "",
        NoDefaultCurrentDirectoryInExePath: undefined,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    const started = JSON.parse(result.stdout);
    assert.deepEqual(started.args, ["backup", "verify", "--file", "a.backup"]);
    assert.equal(fs.realpathSync(started.cwd), fs.realpathSync(path.join(installRoot, "app", "gateway")));
    assert.equal(started.root, path.join(installRoot, "runtime-root"));
    assert.equal(started.app, path.join(installRoot, "app"));
    assert.equal(started.host, "127.0.0.1");
    assert.match(started.port, /^\d+$/);
    assert.equal(started.programLookup, process.platform === "win32" ? "goatcitadel" : undefined);
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});

test("the launcher applies the program lookup setting before it does anything else", () => {
  const source = fs.readFileSync(launcherPath, "utf8");
  const body = source
    .replace(/^#!.*\n/, "")
    .replace(/^(?:\s*(?:\/\/.*|import [^;]+;))+/, "")
    .trimStart();
  assert.equal(
    body.split("\n", 1)[0],
    'if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath ??= "goatcitadel";',
  );
});

test("installer backup preflight uses the staged launcher on a fresh Windows install", { skip: process.platform !== "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel staged preflight "));
  const stageRoot = path.join(root, ".goatcitadel-install-stage");
  const stagedApp = path.join(stageRoot, "app");
  const stagedLauncher = path.join(stagedApp, "bin", "goatcitadel.mjs");
  const runtimeRoot = path.join(root, "runtime-root");
  try {
    writePackagedLayout(stageRoot);
    fs.mkdirSync(path.dirname(stagedLauncher), { recursive: true });
    fs.mkdirSync(path.join(stagedApp, "scripts"));
    fs.copyFileSync(launcherPath, stagedLauncher);
    fs.cpSync(path.join(repoRoot, "scripts", "lib"), path.join(stagedApp, "scripts", "lib"), { recursive: true });
    fs.writeFileSync(path.join(stagedApp, "gateway", "dist", "admin-cli.js"), `
      process.stdout.write(JSON.stringify({
        args: process.argv.slice(2),
        root: process.env.GOATCITADEL_ROOT_DIR,
        app: process.env.GOATCITADEL_APP_DIR,
        port: process.env.GATEWAY_PORT,
      }));
    `);
    const env = {
      ...process.env,
      GOATCITADEL_HOME: "",
      GOATCITADEL_APP_DIR: path.join(root, "app"),
      GOATCITADEL_GATEWAY_URL: "http://127.0.0.1:12345",
    };
    const result = spawnSync(process.execPath, [stagedLauncher, "installer-backup-preflight", root], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      args: ["backup", "prepare-upgrade", "--outgoing-app-dir", path.join(root, "app")],
      root: runtimeRoot,
      app: stagedApp,
      port: "8787",
    });
    assert.equal(fs.existsSync(runtimeRoot), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("packaged update refuses the source-bootstrap updater without deleting the payload", () => {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-packaged-update-"));
  const appRoot = path.join(installRoot, "app");
  const sentinelPath = path.join(appRoot, "keep-me.txt");

  try {
    fs.mkdirSync(path.join(appRoot, "gateway", "dist"), { recursive: true });
    fs.mkdirSync(path.join(appRoot, "mission-control", "dist"), { recursive: true });
    fs.mkdirSync(path.join(appRoot, "runtime"), { recursive: true });
    fs.writeFileSync(path.join(appRoot, "release-manifest.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(appRoot, "gateway", "dist", "main.js"), "\n", "utf8");
    fs.writeFileSync(path.join(appRoot, "mission-control", "dist", "index.html"), "\n", "utf8");
    fs.writeFileSync(path.join(appRoot, "runtime", "ui-static-server.mjs"), "\n", "utf8");
    fs.writeFileSync(sentinelPath, "preserve\n", "utf8");

    const result = spawnSync(process.execPath, [launcherPath, "update", "--install-dir", installRoot], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /managed by the packaged installer/);
    assert.match(result.stderr, /run it to update in place/);
    assert.equal(fs.readFileSync(sentinelPath, "utf8"), "preserve\n");
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});
