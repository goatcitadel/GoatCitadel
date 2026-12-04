import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TARGET_ARCHITECTURES = new Map([
  ["windows-x64", "x64"],
  ["windows-arm64", "arm64"],
]);
const BACKENDS = ["sqlite", "bundled-postgres"];
const BACKUP_FAILURES = ["backup-create-failure", "backup-verify-failure"];
const SCENARIOS = ["clean-upgrade", ...BACKUP_FAILURES, "migration-failure", "first-launch-failure"];

async function sha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function readInstaller(input) {
  if (typeof input?.version !== "string" || !input.version.trim() || !/^[0-9a-f]{40}$/.test(input.commit ?? "")) {
    throw new Error("Upgrade recovery proof requires an exact installer version and source commit.");
  }
  const installerSha256 = await sha256(input.installerPath);
  if (installerSha256 !== input.installerSha256) {
    throw new Error("Upgrade recovery installer digest does not match the pinned digest.");
  }
  return { version: input.version, commit: input.commit, installerSha256 };
}

async function readBackup(backup) {
  if (![backup?.created, backup?.verified, backup?.contractVerified].every((value) => typeof value === "boolean")) {
    throw new Error("Each recovery scenario must record all three backup checks.");
  }
  if (
    backup.created !== Boolean(backup.manifestPath) ||
    (!backup.created && (backup.verified || backup.contractVerified))
  ) {
    throw new Error("Recovery backup checks disagree with the presence of a backup manifest.");
  }
  return {
    created: backup.created,
    verified: backup.verified,
    contractVerified: backup.contractVerified,
    manifestSha256: backup.created ? await sha256(backup.manifestPath) : null,
  };
}

async function readScenario(row, source, backupFailureExitCode) {
  const { name, storageBackend, installerExitCode, firstLaunchExitCode } = row;
  const label = `${storageBackend}/${name}`;
  const backup = await readBackup(row.backup);
  const verified = backup.created && backup.verified && backup.contractVerified;
  const backupFailure = BACKUP_FAILURES.includes(name);
  let retryBackup = null;
  if (backupFailure) {
    const creationMatchesFault = backup.created === (name === "backup-verify-failure");
    retryBackup = await readBackup(row.retryBackup);
    if (
      installerExitCode !== backupFailureExitCode ||
      firstLaunchExitCode !== null ||
      !creationMatchesFault ||
      verified ||
      row.appIntact !== true ||
      row.profileIntact !== true ||
      row.priorBuildReadable !== true ||
      !retryBackup.created ||
      !retryBackup.verified ||
      !retryBackup.contractVerified ||
      retryBackup.manifestSha256 === backup.manifestSha256
    ) {
      throw new Error(`${label} did not prove the upgrade stopped safely and required a fresh verified backup.`);
    }
  } else if (name === "clean-upgrade") {
    if (installerExitCode !== 0 || firstLaunchExitCode !== 0 || !verified || row.profileIntact !== true) {
      throw new Error(`${label} did not prove a verified backup and a successful upgrade with data preserved.`);
    }
  } else if (
    installerExitCode !== 0 ||
    !Number.isInteger(firstLaunchExitCode) ||
    firstLaunchExitCode === 0 ||
    !verified ||
    row.activeRuntimeRestoreRefused !== true ||
    row.recovered !== true ||
    row.priorBuildReadable !== true ||
    row.profileIntact !== true
  ) {
    throw new Error(`${label} did not prove offline recovery and prior-build readback after a failed first launch.`);
  }

  return {
    name,
    storageBackend,
    status: "passed",
    fromVersion: source.version,
    fromCommit: source.commit,
    fromInstallerSha256: source.installerSha256,
    installerExitCode,
    firstLaunchExitCode,
    backup,
    appIntact: row.appIntact === true,
    profileIntact: row.profileIntact === true,
    recovered: row.recovered === true,
    priorBuildReadable: row.priorBuildReadable === true,
    activeRuntimeRestoreRefused: row.activeRuntimeRestoreRefused === true,
    retryBackup,
  };
}

export async function writeUpgradeRecoveryProof(input, outputDirectory) {
  const { target, nativeArchitecture, windowsBuild, producerRunId, producerRunAttempt, backupFailureExitCode } = input;
  if (!TARGET_ARCHITECTURES.has(target) || TARGET_ARCHITECTURES.get(target) !== nativeArchitecture) {
    throw new Error("Recovery proof must run on the native Windows architecture for the target.");
  }
  if (
    typeof windowsBuild !== "string" ||
    !/^\d+(?:\.\d+)*$/.test(windowsBuild) ||
    typeof producerRunId !== "string" ||
    !/^[1-9]\d*$/.test(producerRunId) ||
    !Number.isSafeInteger(producerRunAttempt) ||
    producerRunAttempt < 1 ||
    !Number.isInteger(backupFailureExitCode) ||
    backupFailureExitCode === 0
  ) {
    throw new Error("Recovery proof requires runner provenance and the designated nonzero backup failure exit code.");
  }

  const expected = new Set(BACKENDS.flatMap((backend) => SCENARIOS.map((scenario) => `${backend}/${scenario}`)));
  for (const row of input.scenarios) {
    if (!expected.delete(`${row.storageBackend}/${row.name}`)) {
      throw new Error(`Unexpected or duplicate recovery scenario: ${row.storageBackend}/${row.name}.`);
    }
  }
  if (expected.size > 0) {
    throw new Error(`Missing recovery scenarios: ${[...expected].join(", ")}.`);
  }

  const candidate = await readInstaller(input.candidate);
  const sources = new Map(
    await Promise.all(BACKENDS.map(async (backend) => [backend, await readInstaller(input.sources[backend])])),
  );
  const scenarios = [];
  for (const row of input.scenarios) {
    scenarios.push(await readScenario(row, sources.get(row.storageBackend), backupFailureExitCode));
  }
  const outputPath = path.join(outputDirectory, `${target}-upgrade-recovery-proof.json`);
  await writeFile(
    outputPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: "goatcitadel-upgrade-recovery-proof",
        target,
        nativeArchitecture,
        windowsBuild,
        producerRunId,
        producerRunAttempt,
        backupFailureExitCode,
        candidateVersion: candidate.version,
        candidateCommit: candidate.commit,
        candidateInstallerSha256: candidate.installerSha256,
        scenarios,
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
  return outputPath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , observationsPath, outputDirectory, ...extra] = process.argv;
  if (!observationsPath || !outputDirectory || extra.length) {
    throw new Error("Usage: node windows-upgrade-recovery-proof.mjs <observations-json> <output-directory>");
  }
  const observations = JSON.parse(await readFile(observationsPath, "utf8"));
  console.log(await writeUpgradeRecoveryProof(observations, outputDirectory));
}
