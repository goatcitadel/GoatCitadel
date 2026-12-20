// Test fixtures for release-candidate acceptance: GitHub run metadata and evidence for
// one candidate commit, shaped like the real release-installers and release-proof runs.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LIVE_ACCEPTANCE_ARTIFACT,
  LIVE_CHECK_FILES,
  betaUpgradeArtifact,
  betaUpgradeFile,
  candidateInstallerArtifact,
  candidateInstallerFile,
  deriveAcceptanceRecord,
} from "./release-acceptance.mjs";

export const FIXTURE_REPOSITORY = "goatcitadel/GoatCitadel";
export const FIXTURE_ACTOR = "release-owner";
export const FIXTURE_EXE_BYTES = Object.freeze({
  "windows-x64": "unsigned x64 candidate installer\n",
  "windows-arm64": "unsigned arm64 candidate installer\n",
});

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

export function fixtureRun(id, { commit, workflowPath, event = "workflow_dispatch", ...overrides }) {
  return {
    id,
    run_attempt: 1,
    path: workflowPath,
    event,
    status: "completed",
    conclusion: "success",
    head_sha: commit,
    repository: { full_name: FIXTURE_REPOSITORY },
    head_repository: { full_name: FIXTURE_REPOSITORY },
    actor: { login: FIXTURE_ACTOR },
    ...overrides,
  };
}

export function acceptanceFixture({ commit = "a".repeat(40), version = "1.0.0" } = {}) {
  const runs = {
    candidate: fixtureRun(501, { commit, workflowPath: ".github/workflows/release-installers.yml" }),
    live: fixtureRun(502, { commit, workflowPath: ".github/workflows/release-installers.yml" }),
    releaseProof: fixtureRun(503, {
      commit,
      workflowPath: ".github/workflows/verification-1-0-release-proof.yml",
      event: "schedule",
    }),
  };
  const installers = Object.fromEntries(
    Object.entries(FIXTURE_EXE_BYTES).map(([target, bytes]) => [
      target,
      { sha256: sha256(bytes), sidecarSha256: sha256(bytes) },
    ]),
  );
  const betaUpgrades = Object.fromEntries(
    Object.keys(FIXTURE_EXE_BYTES).map((target) => [
      target,
      {
        target,
        storageBackend: "sqlite",
        fromVersion: "0.9.2-beta.2",
        fromCommit: "627c83d8afa870f5278816a30b1677e29d7fda83",
        fromInstallerSha256: "c".repeat(64),
        candidateVersion: version,
        candidateCommit: commit,
        candidateInstallerSha256: installers[target].sha256,
        betaSeedDependency: null,
        retained: ["workspace", "chat transcript", "guidance file", "workspace setting", "uninstalled profile data"],
      },
    ]),
  );
  const liveCheck = { status: "passed", sourceCommit: commit, target: "windows-x64", node: "22.23.4" };
  const live = {
    lifecycle: {
      sourceCommit: commit,
      sourceModified: false,
      candidateVersion: version,
      target: "windows-x64",
      installerSha256: installers["windows-x64"].sha256,
      installedManifestSha256: "d".repeat(64),
      authenticode: "NotSigned",
      windowsVersion: "10.0.26100.0",
      runnerArchitecture: "X64",
      installerRunId: "501",
      nativeFirstLaunch: true,
      installedPayloadValidated: true,
      uninstallVerified: true,
    },
    liveProvider: { ...liveCheck, provider: "ollama" },
    liveChannel: { ...liveCheck, transport: "ntfy" },
    governedApproval: { ...liveCheck, durableStatus: "completed" },
  };
  return {
    repository: FIXTURE_REPOSITORY,
    commit,
    version,
    tag: `v${version}`,
    runs,
    evidence: { installers, betaUpgrades, live },
    links: {},
    recordedBy: FIXTURE_ACTOR,
    recordedAt: "2026-11-30T12:00:00.000Z",
  };
}

export function fixtureRecord(options) {
  return deriveAcceptanceRecord(acceptanceFixture(options));
}

/** Writes the downloaded-artifact layout the gate reads: one folder per artifact. */
export function writeEvidenceTree(root, fixture, { bom = false } = {}) {
  const json = (value) => `${bom ? "﻿" : ""}${JSON.stringify(value, null, 2)}\n`;
  const write = (artifact, file, text) => {
    const filePath = path.join(root, artifact, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  };
  for (const [target, bytes] of Object.entries(FIXTURE_EXE_BYTES)) {
    write(candidateInstallerArtifact(target), candidateInstallerFile(target), bytes);
    write(
      candidateInstallerArtifact(target),
      `${candidateInstallerFile(target)}.sha256`,
      `${sha256(bytes)} *${candidateInstallerFile(target)}\n`,
    );
    write(betaUpgradeArtifact(target), betaUpgradeFile(target), json(fixture.evidence.betaUpgrades[target]));
  }
  write(LIVE_ACCEPTANCE_ARTIFACT, "lifecycle.json", json(fixture.evidence.live.lifecycle));
  for (const [row, file] of Object.entries(LIVE_CHECK_FILES)) {
    write(LIVE_ACCEPTANCE_ARTIFACT, file, json(fixture.evidence.live[row]));
  }
  return root;
}

const pins = JSON.parse(fs.readFileSync(new URL("../packaging/windows-upgrade-baselines.json", import.meta.url)));

export function fixtureUpgradeProof(record, key, target) {
  const { commit } = record;
  const { sha256 } = record.installers[target];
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
    candidateVersion: record.version,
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
