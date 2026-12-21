import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureUpgradeProof } from "./release-acceptance.fixture.mjs";
import { checkMatrix, distributionTag } from "./windows-unsigned.mjs";
import { ACCEPTANCE_TARGETS, candidateInstallerFile } from "./release-acceptance.mjs";

const sha256 = "f".repeat(64);
const commit = "b".repeat(40);
const record = {
  version: "1.0.0",
  commit,
  installers: Object.fromEntries(ACCEPTANCE_TARGETS.map((t) => [t, { fileName: candidateInstallerFile(t), sha256 }])),
};
test("only the reviewed controller snapshot yields the bare manual Stable tag", () => {
  const proof = {
    tag: "1.0.0",
    commit,
    installers: record.installers,
    runs: [
      { file: "release-candidate-acceptance.yml", latest: true, id: 11 },
      { file: "windows-unsigned-upgrades.yml", latest: true, id: 12 },
    ],
  };
  const env = {
    GITHUB_WORKFLOW_REF: "goatcitadel/GoatCitadel/.github/workflows/release-controller.yml@refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    STABLE_SNAPSHOT: JSON.stringify(proof),
    ACCEPTANCE_RUN: "11",
    UPGRADE_RUN: "12",
  };
  assert.equal(distributionTag(record, {}), "windows-unsigned-1.0.0");
  assert.equal(distributionTag(record, env), "1.0.0");
  for (const change of [
    { GITHUB_WORKFLOW_REF: "other" },
    { GITHUB_REF_PROTECTED: "false" },
    { ACCEPTANCE_RUN: "10" },
    { UPGRADE_RUN: "10" },
    { STABLE_SNAPSHOT: "{}" },
  ])
    assert.throws(() => distributionTag(record, { ...env, ...change }));
  for (const change of [{ version: "1.0.1" }, { commit: "c".repeat(40) }, { installers: {} }]) {
    assert.throws(() => distributionTag({ ...record, ...change }, env));
  }
});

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
