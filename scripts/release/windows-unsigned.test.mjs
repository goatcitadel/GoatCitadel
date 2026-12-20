import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureUpgradeProof } from "./release-acceptance.fixture.mjs";
import { checkMatrix } from "./windows-unsigned.mjs";
import { ACCEPTANCE_TARGETS, candidateInstallerFile } from "./release-acceptance.mjs";

const sha256 = "f".repeat(64);
const commit = "b".repeat(40);
const record = {
  version: "1.0.0",
  commit,
  installers: Object.fromEntries(ACCEPTANCE_TARGETS.map((t) => [t, { fileName: candidateInstallerFile(t), sha256 }])),
};
function row(key, target) {
  return fixtureUpgradeProof(record, key, target);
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
