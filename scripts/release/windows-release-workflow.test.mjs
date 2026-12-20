import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RELEASE_ASSETS, WINDOWS_TARGETS } from "./windows-release-inventory.mjs";

const commit = "a".repeat(40);
const tag = "v1.0.0";
const publisher = "CN=Release Fixture";
const msix = "GoatCitadel-Mission-Control-Windows-Identity.msix";
const host = "GoatCitadel-Mission-Control-Windows.exe";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const windows = process.platform === "win32";
const shellEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(path|home|userprofile|systemroot|comspec|programfiles|programdata|temp|tmp|localappdata|appdata|psmodulepath)$/iu.test(
      name,
    ),
  ),
);

function step(workflow, name) {
  const text = readFileSync(
    new URL("../../.github/workflows/" + workflow + ".yml", import.meta.url),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const block = text.split("\n      - name: " + name + "\n")[1]?.split(/\n(?:      - |  [\w-]+:)/u)[0];
  const script = block?.split(/^ {8}run: \|\n/mu)[1]?.replace(/^ {10}/gmu, "");
  assert.ok(script, name);
  return script;
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "goat-release-workflow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, name, bytes) {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Version"]).status === 0;

function admit(t, target, stage, change = {}) {
  const root = workspace(t);
  const input = join(root, "signing-input");
  const output = join(root, "admission.txt");
  const components = stage === "component";
  const exe = components ? host : "GoatCitadel-Setup-" + target + ".exe";
  // Only the DOS header, PE signature and machine field are read. No fixture is executed.
  const bytes = Buffer.alloc(128);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(change.machine ?? (target === "windows-x64" ? 0x8664 : 0xaa64), 68);
  write(input, exe, bytes);
  write(input, exe + ".sha256", change.checksum ?? hash(bytes).toUpperCase());
  write(input, msix, "fixture");
  write(
    input,
    "identity-manifest.json",
    JSON.stringify({
      signed: !components,
      fileName: msix,
      publisher,
      version: "1.0.0.0",
      packageName: "GoatCitadel.MissionControl.Windows",
      sha256: hash("fixture"),
      ...change.identity,
    }),
  );
  if (change.extra) write(input, "stray.exe", "extra");
  if (!components) {
    write(input, msix + ".sha256", hash("fixture") + " *" + msix);
    write(
      input,
      "app/release-manifest.json",
      JSON.stringify({
        target,
        version: "1.0.0",
        sourceCommit: commit,
        sourceModified: false,
        ...change.runtime,
      }),
    );
  }
  const script = step("windows-release-sign", "Check the inventory and digests before requesting an identity");
  const result = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: root,
    env: {
      ...shellEnv,
      GITHUB_WORKSPACE: root,
      GITHUB_OUTPUT: output,
      TARGET: target,
      STAGE: stage,
      PUBLISHER: publisher,
      RELEASE_TAG: tag,
      GITHUB_SHA: commit,
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  if (change.reject) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, change.reject);
    assert.equal(existsSync(output), false);
  } else {
    assert.equal(result.status, 0, result.stderr);
    const names = components ? [exe, msix] : [exe];
    assert.equal(readFileSync(output, "utf8").trim(), "files=" + names.map((name) => join(input, name)).join(","));
  }
}

for (const target of WINDOWS_TARGETS) {
  test("Windows signer admits only the two components then the installer for " + target, { skip: !hasPwsh }, (t) => {
    admit(t, target, "component");
    admit(t, target, "installer");
  });
}

for (const [stage, change, reject] of [
  ["component", { extra: true }, /Unexpected signing inventory/u],
  ["component", { checksum: "wrong" }, /EXE digest mismatch/u],
  ["component", { machine: 0x8664 }, /Wrong Windows host architecture/u],
  ["component", { identity: { signed: true } }, /Identity input does not match/u],
  ["component", { identity: { publisher: "CN=Other" } }, /Identity input does not match/u],
  ["installer", { identity: { sha256: "wrong" } }, /Identity input does not match/u],
  ["installer", { runtime: { target: "windows-x64" } }, /Installer input does not match/u],
  ["installer", { runtime: { sourceCommit: "b".repeat(40) } }, /Installer input does not match/u],
  ["installer", { runtime: { sourceModified: 0 } }, /Installer input does not match/u],
  ["installer", { runtime: { version: [] } }, /Invalid runtime field version/u],
]) {
  test("Windows signer refuses " + JSON.stringify(change), { skip: !hasPwsh }, (t) => {
    admit(t, "windows-arm64", stage, { ...change, reject });
  });
}

const bash = windows ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe") : "/bin/bash";
const bashArgs = ["--noprofile", "--norc", "-c"];
const prefix = windows ? 'export PATH=/usr/bin:$PATH; jq() { command jq -b "$@"; }\n' : "";
const canStage =
  ["linux", "win32"].includes(process.platform) &&
  spawnSync(bash, [...bashArgs, prefix + "command jq --version && sha256sum --version"], { env: shellEnv }).status ===
    0;

test("publication requires independent approval of the exact 23 staged files", { skip: !canStage }, (t) => {
  const root = workspace(t);
  const stage = join(root, "signed-release-output");
  const stamp = join(root, "job-output");
  const full = (path) => (windows ? path.replaceAll("\\", "/") : path);
  const run = (name, cwd, env = {}, mock = "") => {
    const command = step("release-installers", name);
    assert.doesNotMatch(command, /gh api|gh release|curl |git push/u);
    return spawnSync(bash, [...bashArgs, prefix + mock + command], {
      cwd,
      env: {
        ...shellEnv,
        GITHUB_REF: "refs/tags/" + tag,
        RELEASE_TAG: tag,
        GITHUB_SHA: commit,
        GITHUB_ENV: full(join(root, "job-env")),
        GITHUB_STEP_SUMMARY: full(join(root, "summary")),
        GITHUB_OUTPUT: full(stamp),
        RUNNER_TEMP: full(root),
        ...env,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
  };
  const files = [
    ...RELEASE_ASSETS.map((file) => "release-artifacts/" + file),
    "artifacts/release/goatcitadel-v1.0.0.cyclonedx.json",
    "artifacts/release/release-certificate.json",
    "artifacts/release/release-certificate.sigstore.json",
    ...["release-evidence", "release-package", "windows-arm64-verified", "windows-x64-verified"].map(
      (name) => "artifacts/release/package/GoatCitadel-v1.0.0-" + name + ".zip",
    ),
  ];
  // Exercise both inventory comparisons and the real signing command arguments without an identity.
  for (const file of files) {
    if (!file.startsWith("release-artifacts/") || !file.endsWith(".sigstore.json")) write(root, file, file);
  }
  const check = run("Verify release artifact matrix", root);
  assert.equal(check.status, 0, check.stderr);
  const sign = run(
    "Sign and verify the fixed release artifact set",
    root,
    {},
    `
    cosign() {
      case "$1" in
        sign-blob)
          [[ "$#" == 5 && "$2" == --yes && "$3" == --bundle && "$4" == "$5.sigstore.json" && -f "$5" ]] || return 11
          printf '%s' "$5" > "$4"
          ;;
        verify-blob)
          [[ "$2" == --bundle && -f "$3" && "$(cat "$3")" == "\${!#}" ]] || return 12
          [[ "$*" == *"--certificate-github-workflow-sha $GITHUB_SHA"* ]] || return 13
          printf '%s\\n' "$3" >> verified
          ;;
        *) return 14 ;;
      esac
    }
  ` + "\n",
  );
  assert.equal(sign.status, 0, sign.stderr);
  const bundles = files.filter((file) => file.startsWith("release-artifacts/") && file.endsWith(".sigstore.json"));
  assert.equal(bundles.length, 4);
  assert.deepEqual(readFileSync(join(root, "verified"), "utf8").trim().split("\n").sort(), bundles.sort());
  write(
    root,
    "artifacts/release/release-certificate.json",
    JSON.stringify({
      schemaVersion: 2,
      releaseAssets: RELEASE_ASSETS.map((relativePath) => ({ relativePath })),
    }),
  );
  const staged = run("Stage closed-world signed release output", root);
  assert.equal(staged.status, 0, staged.stderr);
  const digest = hash(
    files
      .sort()
      .map((name) => hash(readFileSync(join(root, name))) + " *./" + name + "\n")
      .join(""),
  );
  assert.equal(readFileSync(stamp, "utf8").trim(), "signed_digest=" + digest);
  const approval = tag + "@" + commit + ":" + digest;
  const approve = (value) =>
    run("Require explicit publication authorization for these signed bytes", stage, {
      APPROVED_PUBLICATION: value,
      SIGNED_DIGEST: digest,
    });
  for (const value of ["", "true", tag + "@" + commit, approval.replace(commit, "b".repeat(40)), approval + "0"]) {
    assert.equal(approve(value).status, 1);
  }
  assert.equal(approve(approval).status, 0);
  const validate = () => run("Validate closed-world publish input", stage, { SIGNED_DIGEST: digest });
  const valid = validate();
  assert.equal(valid.status, 0, valid.stderr);
  write(stage, files[0], "different bytes");
  assert.equal(validate().status, 1);
  write(stage, files[0], readFileSync(join(root, files[0])));
  write(stage, "experimental.dmg", "unexpected");
  assert.equal(validate().status, 1);
});
