import path from "node:path";
import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { atomicCompareAndPublishJson, atomicCompareAndRemove } from "./managed-runtime-lifecycle.mjs";

const SHA = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/iu;
const BACKUP = /^pre-upgrade-[a-z0-9._-]{1,180}$/u;
const MAX_SETUP_BYTES = 2 * 1024 ** 3;
const SIDECARS = ["release-certificate.json", "release-certificate.sigstore.json"];
const ROLLBACK_PROTOCOL = 2;

function locations(root) {
  const updates = path.join(root, "runtime", "updates");
  return {
    store: path.join(updates, "installed"),
    pending: path.join(updates, "rollback-pending.json"),
    receipt: path.join(updates, "last-rollback-result.json"),
  };
}

export async function assertRegularRollbackPath(file) {
  for (let candidate = path.resolve(file); ; candidate = path.dirname(candidate)) {
    const info = await lstat(candidate).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isSymbolicLink()) throw new Error("Rollback cannot follow a symbolic link or junction.");
    if (candidate === path.dirname(candidate)) return;
  }
}

async function readRecord(file, limit = 64 * 1024) {
  await assertRegularRollbackPath(file);
  const info = await lstat(file);
  if (!info.isFile() || info.size > limit) throw new Error("Rollback evidence is not a bounded regular file.");
  return JSON.parse(await readFile(file, "utf8"));
}

async function digest(file, limit) {
  await assertRegularRollbackPath(file);
  const info = await lstat(file);
  if (!info.isFile() || info.size > limit || !info.size)
    throw new Error("The retained installer or evidence is unavailable.");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function bindingKey(binding) {
  return JSON.stringify([binding.targetBuild, binding.installerSha256, binding.backupName]);
}

export function compareRollbackVersions(left, right) {
  const parts = (version) => version.split(/-(.*)/su);
  const [a, aSuffix] = parts(left);
  const [b, bSuffix] = parts(right);
  const aCore = a.split(".").map(BigInt);
  const bCore = b.split(".").map(BigInt);
  for (let index = 0; index < 3; index += 1) {
    if (aCore[index] !== bCore[index]) return aCore[index] > bCore[index] ? 1 : -1;
  }
  if (aSuffix === bSuffix) return 0;
  if (!aSuffix || !bSuffix) return !aSuffix ? 1 : -1;
  const keysA = aSuffix.split(".");
  const keysB = bSuffix.split(".");
  for (let index = 0; index < Math.min(keysA.length, keysB.length); index += 1) {
    const first = keysA[index];
    const second = keysB[index];
    if (first === second) continue;
    const numberA = /^\d+$/u.test(first);
    const numberB = /^\d+$/u.test(second);
    if (numberA && numberB) {
      if (BigInt(first) === BigInt(second)) continue;
      return BigInt(first) > BigInt(second) ? 1 : -1;
    }
    if (numberA !== numberB) return numberA ? -1 : 1;
    return first > second ? 1 : -1;
  }
  return Math.sign(keysA.length - keysB.length);
}

export async function readRollbackBuild(app) {
  const { version, sourceCommit, target } = await readRecord(path.join(app, "release-manifest.json"), 16 * 1024 ** 2);
  if (!VERSION.test(version) || !COMMIT.test(sourceCommit) || !/^windows-(?:x64|arm64)$/u.test(target)) {
    throw new Error("The Windows build identity could not be verified.");
  }
  return { version, sourceCommit, target, build: version + "-" + sourceCommit };
}

export async function readRollbackJournal(root) {
  try {
    const journal = await readRecord(locations(root).pending);
    if (
      journal.schemaVersion !== 1 ||
      !journal.request ||
      !BACKUP.test(journal.request.backupName) ||
      !BACKUP.test(journal.recoveryBackupName) ||
      !SHA.test(journal.request.installerSha256) ||
      !SHA.test(journal.backupManifestSha256)
    ) {
      throw new Error("The rollback journal is invalid. Open the recovery log before starting GoatCitadel.");
    }
    return journal;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function listWindowsRollback(root, active, pairs) {
  const { store } = locations(root);
  const names = await readdir(store, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const options = [];
  for (const dir of names) {
    if (!dir.isDirectory() || dir.name === active.build) continue;
    const folder = path.join(store, dir.name);
    let evidence;
    try {
      evidence = await readRecord(path.join(folder, "evidence.json"));
    } catch {
      // An incomplete retained artifact is not eligible.
      continue;
    }
    const { version, sourceCommit, build, target, installedAt, installerSha256, installerSizeBytes } = evidence;
    if (
      evidence.schemaVersion !== 1 ||
      ![1, ROLLBACK_PROTOCOL].includes(evidence.rollbackProtocol) ||
      !VERSION.test(version) ||
      !COMMIT.test(sourceCommit) ||
      build !== dir.name ||
      build !== version + "-" + sourceCommit ||
      target !== active.target ||
      !Number.isFinite(Date.parse(installedAt)) ||
      !SHA.test(installerSha256) ||
      !Number.isSafeInteger(installerSizeBytes) ||
      installerSizeBytes <= 0 ||
      installerSizeBytes > MAX_SETUP_BYTES ||
      compareRollbackVersions(version, active.version) > 0
    )
      continue;
    const option = { targetBuild: build, version, installedAt };
    const sameVersion = compareRollbackVersions(version, active.version) === 0;
    const pair = pairs.backups.find(
      (entry) =>
        entry.targetBuild === build &&
        BACKUP.test(entry.backupName) &&
        (!sameVersion || entry.successorBuild === active.build),
    );
    if (sameVersion && (!pair || evidence.rollbackProtocol !== ROLLBACK_PROTOCOL)) continue;
    if (pairs.databaseDriver !== "sqlite" || !pair) {
      options.push({
        ...option,
        state: "blocked",
        reason:
          pairs.databaseDriver !== "sqlite"
            ? "PostgreSQL rollback requires offline database recovery."
            : "A verified backup for this version is missing.",
      });
      continue;
    }
    const request = { targetBuild: build, installerSha256, backupName: pair.backupName };
    const installer = await lstat(path.join(folder, "installer.exe")).catch(() => null);
    if (!installer?.isFile() || installer.size === 0 || installer.size > MAX_SETUP_BYTES) {
      options.push({ ...option, state: "blocked", reason: "The retained installer is unavailable." });
      continue;
    }
    const suffix = createHash("sha256")
      .update(active.build + bindingKey(request))
      .digest("hex")
      .slice(0, 24);
    options.push({
      ...option,
      state: "ready",
      request,
      restorePointAt: pair.restorePointAt,
      recoveryBackupName: "pre-upgrade-rollback-" + suffix,
    });
  }
  return options.sort((a, b) => Date.parse(b.installedAt) - Date.parse(a.installedAt)).slice(0, 2);
}

async function inspectRollback(root, active, pairs, request, verifyBackup) {
  const options = await listWindowsRollback(root, active, pairs);
  const selected = options.find(
    (option) => option.state === "ready" && bindingKey(option.request) === bindingKey(request),
  );
  if (!selected) throw new Error("No verified backup matches the reviewed build.");
  const installer = await validateRetainedSetup(root, selected.request);
  const { manifestSha256: backupManifestSha256 } = await verifyBackup(selected.request);
  if (!SHA.test(backupManifestSha256)) throw new Error("The reviewed archive digest could not be verified.");
  const existing = await readRollbackJournal(root);
  const journal = {
    schemaVersion: 1,
    sourceBuild: active.build,
    request: selected.request,
    recoveryBackupName: selected.recoveryBackupName,
    backupManifestSha256,
  };
  if (existing) {
    if (
      existing.sourceBuild !== active.build ||
      bindingKey(existing.request) !== bindingKey(request) ||
      existing.recoveryBackupName !== journal.recoveryBackupName ||
      existing.backupManifestSha256 !== backupManifestSha256
    ) {
      throw new Error("A different rollback transaction is already pending.");
    }
  }
  return { installer, journal, existing };
}

// This value crosses the desktop/helper boundary. It is a comparison value, never authority to arm.
function encodeHandoff(journal) {
  return Buffer.from(JSON.stringify(journal)).toString("base64url");
}

export async function prepareWindowsRollback(root, active, pairs, request, verifyBackup) {
  const { installer, journal } = await inspectRollback(root, active, pairs, request, verifyBackup);
  return { installer, recoveryBackupName: journal.recoveryBackupName, handoff: encodeHandoff(journal) };
}

// The helper that armed this attempt owns the pipe. EOF or a timeout is ambiguous.
export function awaitSetupDispatch() {
  return new Promise((resolve) => {
    const input = createInterface({ input: process.stdin, terminal: false });
    const timer = setTimeout(() => input.close(), 15_000);
    input.once("close", () => {
      clearTimeout(timer);
      resolve("unknown");
    });
    input.once("line", (line) => {
      resolve(line);
      input.close();
    });
    process.stdout.write("armed\n");
  });
}

// The source launcher owns the profile lock through the detached helper's dispatch acknowledgement.
// A lost reply, a rejected Setup or a retry of a previous journal must leave the interlock in place.
export async function armWindowsRollback(root, pairs, handoff, verifyBackup, dispatch) {
  if (typeof handoff !== "string" || !/^[a-zA-Z0-9_-]{1,4096}$/u.test(handoff)) {
    throw new Error("The rollback handoff is invalid.");
  }
  const reviewed = JSON.parse(Buffer.from(handoff, "base64url").toString("utf8"));
  const app = path.join(root, "app");
  const active = await readRollbackBuild(app);
  if (reviewed?.sourceBuild !== active.build || !reviewed.request) throw new Error("The installed build changed.");
  const { journal, existing } = await inspectRollback(root, active, pairs, reviewed.request, verifyBackup);
  if (encodeHandoff(journal) !== handoff) throw new Error("The reviewed rollback changed before handoff.");

  const verified = await readRollbackBuild(app);
  if (verified.build !== active.build || verified.target !== active.target)
    throw new Error("The installed build changed.");
  const filePath = locations(root).pending;
  let created;
  if (!existing) {
    await assertRegularRollbackPath(filePath);
    created = atomicCompareAndPublishJson({
      filePath,
      expectedFingerprint: null,
      value: { ...journal, attemptId: randomUUID() },
    });
    if (!created.published) throw new Error("The rollback transaction changed before handoff.");
  }
  const outcome = await dispatch?.();
  if (!created || outcome !== "not-started") return;
  const current = await readRollbackBuild(app);
  await assertRegularRollbackPath(filePath);
  if (
    current.build !== active.build ||
    current.target !== active.target ||
    !atomicCompareAndRemove({ filePath, expectedFingerprint: created.fingerprint }).removed
  ) {
    throw new Error("The rollback transaction changed. The startup hold remains in place.");
  }
}

async function validateRetainedSetup(root, request) {
  const separator = request.targetBuild.lastIndexOf("-");
  if (
    !VERSION.test(request.targetBuild.slice(0, separator)) ||
    !COMMIT.test(request.targetBuild.slice(separator + 1)) ||
    !SHA.test(request.installerSha256)
  )
    throw new Error("The target installer identity is invalid.");
  const folder = path.join(locations(root).store, request.targetBuild);
  const evidence = await readRecord(path.join(folder, "evidence.json"));
  const installer = path.join(folder, "installer.exe");
  if (
    ![1, ROLLBACK_PROTOCOL].includes(evidence.rollbackProtocol) ||
    evidence.build !== request.targetBuild ||
    evidence.installerSha256 !== request.installerSha256 ||
    (await digest(installer, MAX_SETUP_BYTES)) !== request.installerSha256
  ) {
    throw new Error("The retained installer hash does not match the reviewed build.");
  }
  const expected = evidence.detachedEvidence ?? {};
  for (const name of SIDECARS) {
    const sidecar = path.join(folder, "release-evidence", name);
    const present = await lstat(sidecar).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (present || expected[name] !== undefined) {
      if (!SHA.test(expected[name]) || (await digest(sidecar, 2 * 1024 ** 2)) !== expected[name]) {
        throw new Error("The retained release evidence changed.");
      }
    }
  }
  if (Object.keys(expected).length !== 0 && !SIDECARS.every((name) => SHA.test(expected[name]))) {
    throw new Error("The retained release evidence is incomplete.");
  }
  return installer;
}

export async function validateWindowsSetup(root, stagedApp, sourceInstaller, rollback) {
  const pending = await readRollbackJournal(root);
  let current;
  try {
    current = await readRollbackBuild(path.join(root, "app"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const staged = await readRollbackBuild(stagedApp);
  if (!rollback) {
    if (pending) throw new Error("A rollback is pending. Finish recovery before upgrading.");
    if (!current) return;
    const order = compareRollbackVersions(staged.version, current.version);
    if (order < 0) {
      throw new Error("An older installer requires a reviewed rollback from GoatCitadel.");
    }
    if (order === 0) {
      // The same commit can produce different payloads, especially from a modified checkout.
      const manifestHash = (app) => digest(path.join(app, "release-manifest.json"), 16 * 1024 ** 2);
      if ((await manifestHash(stagedApp)) !== (await manifestHash(path.join(root, "app")))) {
        throw new Error("A different build already uses this version. Choose an installer with a newer version.");
      }
    }
    return;
  }
  if (
    !pending ||
    !current ||
    current.build !== pending.sourceBuild ||
    staged.build !== pending.request.targetBuild ||
    staged.target !== current.target ||
    compareRollbackVersions(staged.version, current.version) > 0
  ) {
    throw new Error("Setup does not match a pending reviewed rollback.");
  }
  const retained = await validateRetainedSetup(root, pending.request);
  if (
    path.relative(retained, sourceInstaller) !== "" ||
    (await digest(sourceInstaller, MAX_SETUP_BYTES)) !== pending.request.installerSha256
  ) {
    throw new Error("Use the original retained installer for the reviewed rollback.");
  }
  return pending;
}

export async function completeWindowsRollback(root, active, restore) {
  const journal = await readRollbackJournal(root);
  if (!journal || active.build !== journal.request.targetBuild)
    throw new Error("The restored installer build does not match.");
  const { receipt, pending } = locations(root);
  const result = await readRecord(receipt).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (
    result?.status === "restored" &&
    result.targetBuild === active.build &&
    result.sourceBuild === journal.sourceBuild &&
    result.backupManifestSha256 === journal.backupManifestSha256 &&
    result.recoveryBackupName === journal.recoveryBackupName
  ) {
    await unlink(pending);
    return;
  }
  await restore(journal.request, journal.backupManifestSha256);
  const temporary = receipt + "." + process.pid + ".tmp";
  await writeFile(
    temporary,
    JSON.stringify({
      status: "restored",
      targetBuild: active.build,
      sourceBuild: journal.sourceBuild,
      backupManifestSha256: journal.backupManifestSha256,
      recoveryBackupName: journal.recoveryBackupName,
    }) + "\n",
    { flag: "wx" },
  );
  await rename(temporary, receipt);
  await unlink(pending);
}
