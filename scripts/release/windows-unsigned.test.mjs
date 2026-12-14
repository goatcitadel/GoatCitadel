import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkMatrix } from "./windows-unsigned.mjs";
import { ACCEPTANCE_TARGETS, candidateInstallerFile } from "./release-acceptance.mjs";
const pins = JSON.parse(readFileSync(new URL("../packaging/windows-upgrade-baselines.json", import.meta.url)));
const sha256 = "f".repeat(64);
const commit = "b".repeat(40);
const record = {
  version: "1.0.0",
  commit,
  installers: Object.fromEntries(ACCEPTANCE_TARGETS.map((t) => [t, { fileName: candidateInstallerFile(t), sha256 }])),
};
function row(key, target) {
  const preview = Object.keys(pins).find((p) => key.includes(p)) ?? "f11-retained";
  const pg = key.includes("bundled-postgres");
  const fromInstallerSha256 = pins[preview]?.Installers[target] ?? "e".repeat(64);
  const refusal = { exitCode: 1, preservedOutgoingPayload: true };
  return {
    target,
    preview,
    runnerArchitecture: target.slice(8),
    storageBackend: pg ? "bundled-postgres" : "sqlite",
    candidateCommit: commit,
    candidateVersion: "1.0.0",
    candidateInstallerSha256: sha256,
    outgoingBuildReadback: true,
    fromInstallerSha256,
    fromCommit: pins[preview]?.SourceCommit ?? commit,
    postgresClusterPreserved: pg,
    retained: ["workspace", "chat transcript", "guidance file", "workspace setting", "uninstalled profile data"],
    backupBeforeFirstLaunch: { verified: true, contractVerified: true, hadRetryData: true, manifestSha256: sha256 },
    backupCreateRefusal: refusal,
    backupVerifyRefusal: refusal,
    rollback: pg
      ? { status: "postgres-restore-refused", installerChanged: false }
      : { status: "restored", installerSha256: fromInstallerSha256 },
  };
}
test("requires every native target, database and predecessor", () => {
  const keys = new Set();
  checkMatrix(record, (key, t) => {
    keys.add(key);
    return row(key, t);
  });
  assert.equal(keys.size, 12);
  for (const missing of keys) assert.throws(() => checkMatrix(record, (k, t) => (k === missing ? null : row(k, t))));
});
for (const field of [
  "candidateCommit",
  "candidateInstallerSha256",
  "runnerArchitecture",
  "fromInstallerSha256",
  "backupBeforeFirstLaunch",
  "backupCreateRefusal",
  "backupVerifyRefusal",
  "postgresClusterPreserved",
  "rollback",
  "retained",
]) {
  test("refuses invalid " + field, () =>
    assert.throws(() => checkMatrix(record, (k, t) => ({ ...row(k, t), [field]: null }))),
  );
}
