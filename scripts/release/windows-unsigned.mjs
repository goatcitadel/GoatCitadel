import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ACCEPTANCE_TARGETS,
  candidateInstallerArtifact,
  candidateInstallerFile,
  readAcceptanceEvidence,
} from "./release-acceptance.mjs";

const json = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
const pins = json(new URL("../packaging/windows-upgrade-baselines.json", import.meta.url));
const hash = /^[a-f0-9]{64}$/u;

export function checkMatrix(record, read) {
  assert.match(record.version, /^[1-9]\d*\.\d+\.\d+$/u);
  assert.match(record.commit, /^[a-f0-9]{40}$/u);
  for (const target of ACCEPTANCE_TARGETS) {
    const installer = record.installers[target];
    assert.equal(installer.fileName, candidateInstallerFile(target));
    assert.match(installer.sha256, hash);
    for (const preview of ["preview-0.9.17", "preview-0.9.18", "f11-retained"]) {
      for (const storageBackend of ["sqlite", "bundled-postgres"]) {
        const key = [target, preview, storageBackend, "upgrade-proof"].join("-");
        const proof = read(key, target);
        const pg = storageBackend === "bundled-postgres";
        const expected = {
          target,
          preview,
          storageBackend,
          runnerArchitecture: target.slice(8),
          candidateCommit: record.commit,
          candidateVersion: record.version,
          candidateInstallerSha256: installer.sha256,
          outgoingBuildReadback: true,
        };
        for (const [field, value] of Object.entries(expected)) assert.equal(proof[field], value, key + " " + field);
        const backup = proof.backupBeforeFirstLaunch;
        for (const field of ["verified", "contractVerified", "hadRetryData"]) assert.equal(backup[field], true, key);
        assert.match(backup.manifestSha256, hash);
        for (const refusal of [proof.backupCreateRefusal, proof.backupVerifyRefusal]) {
          assert.ok(Number.isInteger(refusal.exitCode) && refusal.exitCode !== 0, key);
          assert.equal(refusal.preservedOutgoingPayload, true, key);
        }
        for (const item of [
          "workspace",
          "chat transcript",
          "guidance file",
          "workspace setting",
          "uninstalled profile data",
        ]) {
          assert.ok(Array.isArray(proof.retained) && proof.retained.includes(item), key);
        }
        if (pg) assert.equal(proof.postgresClusterPreserved, true, key);
        if (preview === "f11-retained") {
          assert.equal(proof.fromCommit, record.commit, key);
          assert.match(proof.fromInstallerSha256, hash);
          assert.notEqual(proof.fromInstallerSha256, installer.sha256, key);
          assert.equal(proof.rollback.status, pg ? "postgres-restore-refused" : "restored", key);
          if (pg) assert.equal(proof.rollback.installerChanged, false, key);
          else assert.equal(proof.rollback.installerSha256, proof.fromInstallerSha256, key);
        } else {
          assert.equal(proof.fromCommit, pins[preview].SourceCommit, key);
          assert.equal(proof.fromInstallerSha256, pins[preview].Installers[target], key);
        }
      }
    }
  }
}

// Called only after release-acceptance-cli verify has re-derived the entire record.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, evidence, matrix, out] = process.argv.slice(2);
  const record = json(file);
  const { commit, version, installers, candidate, releaseProof, liveAcceptance } = record;
  assert.equal(commit, process.env.GITHUB_SHA);
  assert.equal(version, json("package.json").version);
  checkMatrix(record, (key, target) => json(join(matrix, key, target + "-beta-upgrade-proof.json")));
  const current = await readAcceptanceEvidence(evidence);
  mkdirSync(out);
  for (const target of ACCEPTANCE_TARGETS) {
    const { fileName, sha256 } = installers[target];
    assert.equal(current.installers[target].sha256, sha256);
    assert.equal(current.installers[target].sidecarSha256, sha256);
    copyFileSync(join(evidence, candidateInstallerArtifact(target), fileName), join(out, fileName));
    writeFileSync(join(out, fileName + ".sha256"), sha256 + " *" + fileName + "\n");
  }
  const tag = "windows-unsigned-" + version;
  const manifest = {
    schemaVersion: 1,
    version,
    commit,
    tag,
    publisherSigned: false,
    installers,
    candidate,
    releaseProof,
    liveAcceptance,
    upgradeRun: process.env.UPGRADE_RUN,
    upgradeAttempt: process.env.UPGRADE_ATTEMPT,
  };
  writeFileSync(join(out, "windows-unsigned.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(process.env.GITHUB_OUTPUT, "tag=" + tag + "\n");
}
