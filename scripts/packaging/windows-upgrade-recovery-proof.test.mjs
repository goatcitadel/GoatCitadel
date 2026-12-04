import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeUpgradeRecoveryProof } from "./lib/windows-upgrade-recovery-proof.mjs";

const scenarios = [
  "clean-upgrade",
  "backup-create-failure",
  "backup-verify-failure",
  "migration-failure",
  "first-launch-failure",
];
const backends = ["sqlite", "bundled-postgres"];
const backupFailureExitCode = 41;
const run = promisify(execFile);

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function createFixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "goat-upgrade-recovery-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  async function installer(version, commit, contents) {
    const installerPath = path.join(directory, `${version}.exe`);
    await writeFile(installerPath, contents);
    return { version, commit: commit.repeat(40), installerSha256: digest(contents), installerPath };
  }

  const candidate = await installer("1.0.0", "c", "candidate bytes");
  const sqlite = await installer("0.9.2-beta.2", "a", "sqlite beta bytes");
  const postgres = await installer("0.9.11", "b", "postgres beta bytes");
  const manifestPath = path.join(directory, "manifest.json");
  await writeFile(manifestPath, "backup manifest bytes");
  const retryManifestPath = path.join(directory, "retry-manifest.json");
  await writeFile(retryManifestPath, "fresh backup manifest bytes");
  const input = {
    target: "windows-arm64",
    nativeArchitecture: "arm64",
    windowsBuild: "26200.1000",
    producerRunId: "123456789",
    producerRunAttempt: 2,
    backupFailureExitCode,
    candidate,
    sources: { sqlite, "bundled-postgres": postgres },
    scenarios: backends.flatMap((storageBackend) =>
      scenarios.map((name) => {
        const creationFailed = name === "backup-create-failure";
        const verificationFailed = name === "backup-verify-failure";
        const backupFailed = creationFailed || verificationFailed;
        const recovery = name === "migration-failure" || name === "first-launch-failure";
        return {
          name,
          storageBackend,
          installerExitCode: backupFailed ? backupFailureExitCode : 0,
          firstLaunchExitCode: backupFailed ? null : recovery ? 1 : 0,
          backup: {
            created: !creationFailed,
            verified: !backupFailed,
            contractVerified: !backupFailed,
            manifestPath: creationFailed ? null : manifestPath,
          },
          appIntact: backupFailed,
          profileIntact: true,
          priorBuildReadable: backupFailed || recovery,
          retryBackup: backupFailed
            ? { created: true, verified: true, contractVerified: true, manifestPath: retryManifestPath }
            : null,
          activeRuntimeRestoreRefused: recovery,
          recovered: recovery,
        };
      }),
    ),
  };
  return { directory, input };
}

test("writes both backends' complete evidence using digests and without local paths", async (t) => {
  const { directory, input } = await createFixture(t);
  const outputPath = await writeUpgradeRecoveryProof(input, directory);
  assert.equal(path.basename(outputPath), "windows-arm64-upgrade-recovery-proof.json");
  const raw = await readFile(outputPath, "utf8");
  const proof = JSON.parse(raw);
  assert.equal(proof.producerRunId, input.producerRunId);
  assert.equal(proof.producerRunAttempt, input.producerRunAttempt);
  assert.equal(proof.candidateInstallerSha256, input.candidate.installerSha256);
  assert.equal(proof.scenarios.length, 10);
  assert.ok(proof.scenarios.every((row) => row.status === "passed"));
  for (const row of proof.scenarios) {
    assert.equal(row.fromInstallerSha256, input.sources[row.storageBackend].installerSha256);
    assert.equal(row.backup.manifestSha256, row.backup.created ? digest("backup manifest bytes") : null);
    if (row.retryBackup) assert.equal(row.retryBackup.manifestSha256, digest("fresh backup manifest bytes"));
  }
  assert.doesNotMatch(raw, /installerPath|manifestPath/);
  await assert.rejects(writeUpgradeRecoveryProof(input, directory), { code: "EEXIST" });
});

test("refuses incomplete, duplicate, and wrong-architecture evidence", async (t) => {
  const { directory, input } = await createFixture(t);
  await assert.rejects(
    writeUpgradeRecoveryProof({ ...input, scenarios: input.scenarios.slice(1) }, directory),
    /Missing recovery scenarios/,
  );
  await assert.rejects(
    writeUpgradeRecoveryProof({ ...input, scenarios: [...input.scenarios, input.scenarios[0]] }, directory),
    /duplicate recovery scenario/,
  );
  await assert.rejects(
    writeUpgradeRecoveryProof({ ...input, nativeArchitecture: "x64" }, directory),
    /native Windows architecture/,
  );
});

test("rehashes the candidate and source installers before writing acceptance evidence", async (t) => {
  const { directory, input } = await createFixture(t);
  await assert.rejects(
    writeUpgradeRecoveryProof(
      { ...input, candidate: { ...input.candidate, installerSha256: "0".repeat(64) } },
      directory,
    ),
    /digest does not match/,
  );
  await writeFile(input.sources["bundled-postgres"].installerPath, "modified bytes");
  await assert.rejects(writeUpgradeRecoveryProof(input, directory), /digest does not match/);
});

test("rejects clean upgrades with an incomplete backup and fault rows without required recovery proof", async (t) => {
  const { directory, input } = await createFixture(t);
  const failures = [
    ["clean-upgrade", { backup: { ...input.scenarios[0].backup, contractVerified: false } }, /successful upgrade/],
    ["backup-create-failure", { installerExitCode: 1 }, /stopped safely/],
    [
      "backup-verify-failure",
      { retryBackup: { ...input.scenarios[2].retryBackup, manifestPath: input.scenarios[2].backup.manifestPath } },
      /fresh verified backup/,
    ],
    ["migration-failure", { activeRuntimeRestoreRefused: false }, /offline recovery/],
    ["first-launch-failure", { priorBuildReadable: false }, /prior-build readback/],
  ];
  for (const [name, change, error] of failures) {
    const rows = input.scenarios.map((row) =>
      row.name === name && row.storageBackend === "bundled-postgres" ? { ...row, ...change } : row,
    );
    await assert.rejects(writeUpgradeRecoveryProof({ ...input, scenarios: rows }, directory), error);
  }
});

test("the CLI writes the target artifact from an observations file", async (t) => {
  const { directory, input } = await createFixture(t);
  const observations = path.join(directory, "observations.json");
  await writeFile(observations, JSON.stringify(input));
  const script = fileURLToPath(new URL("./lib/windows-upgrade-recovery-proof.mjs", import.meta.url));
  const { stdout } = await run(process.execPath, [script, observations, directory]);
  const proofPath = path.join(directory, "windows-arm64-upgrade-recovery-proof.json");
  assert.equal(stdout.trim(), proofPath);
  assert.equal(JSON.parse(await readFile(proofPath, "utf8")).scenarios.length, 10);
});
