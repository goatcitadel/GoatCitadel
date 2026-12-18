import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensurePathWithinRoot } from "./backup-published-identity.js";

export async function assertUnpublishedBackupDestination(root: string, target: string): Promise<void> {
  await assertBackupDestination(root, target, "directory");
  try {
    await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("A backup already exists at the selected output path. Choose a different name.");
}

export async function assertBackupDestination(
  runtimeRoot: string,
  target: string,
  kind: "file" | "directory" = "file",
): Promise<void> {
  ensurePathWithinRoot(target, runtimeRoot);
  const relative = path.relative(runtimeRoot, target).split(path.sep);
  let current = runtimeRoot;
  let canonicalRoot: string | undefined;
  for (let depth = 0; depth <= relative.length; depth += 1) {
    if (depth > 0) current = path.join(current, relative[depth - 1]!);
    const stats = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stats) return;
    const regular = depth === relative.length && kind === "file" ? stats.isFile() : stats.isDirectory();
    if (!regular || stats.isSymbolicLink()) {
      throw new Error(`Backup destination must use regular files and directories: ${current}`);
    }
    const canonical = await fs.realpath(current);
    canonicalRoot ??= canonical;
    if (path.relative(path.join(canonicalRoot, ...relative.slice(0, depth)), canonical)) {
      throw new Error(`Backup destination resolves outside its expected path: ${current}`);
    }
  }
}

export async function ownsBackupStage(directory: string, expected: BigIntStats): Promise<boolean> {
  const current = await fs.lstat(directory, { bigint: true });
  return (
    current.isDirectory() &&
    !current.isSymbolicLink() &&
    current.dev === expected.dev &&
    current.ino === expected.ino &&
    current.birthtimeNs === expected.birthtimeNs
  );
}

// A Windows reader may briefly hold a staged file open. Retry only the final rename,
// never the snapshot, and do not publish over a destination created while waiting.
export async function publishStagedBackup(
  root: string,
  staged: string,
  target: string,
  identity: BigIntStats,
): Promise<void> {
  const backoffMs = [25, 50, 100, 200, 400, 500];
  for (let attempt = 0; ; attempt++) {
    if (!(await ownsBackupStage(staged, identity)))
      throw new Error("Backup staging directory changed before publication.");
    await assertUnpublishedBackupDestination(root, target);
    try {
      await fs.rename(staged, target);
      return;
    } catch (error) {
      const pause = backoffMs[attempt];
      const code = (error as NodeJS.ErrnoException).code;
      if (os.platform() !== "win32" || pause === undefined || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) {
        throw error;
      }
      await delay(pause);
    }
  }
}

export async function publishRestoredFile(
  runtimeRoot: string,
  target: string,
  source: string,
  relativePath: string,
): Promise<void> {
  await assertBackupDestination(runtimeRoot, target);
  const directory = path.dirname(target);
  await fs.mkdir(directory, { recursive: true });
  const staging = await fs.mkdtemp(path.join(directory, ".goatcitadel-restore-"));
  const staged = path.join(staging, "file");
  try {
    await fs.copyFile(source, staged, constants.COPYFILE_EXCL);
    await restrictCredentialFilePermsIfSensitive(staged, relativePath);
    await assertBackupDestination(runtimeRoot, target);
    await fs.rename(staged, target);
  } finally {
    await fs.unlink(staged).catch(() => undefined);
    await fs.rmdir(staging).catch(() => undefined);
  }
}

/**
 * Before publishing a sensitive credential file (.env, config/*.json containing
 * auth state, OAuth tokens, signing secrets), lock perms to 0600 so the file
 * is owner-read/write only. No-op on win32 where chmod does not map to ACLs;
 * Windows hardening relies on the parent dir's ACL.
 */
async function restrictCredentialFilePermsIfSensitive(
  absoluteTargetPath: string,
  manifestRelativePath: string,
): Promise<void> {
  if (!isSensitiveCredentialFile(manifestRelativePath)) {
    return;
  }
  if (process.platform === "win32") {
    return;
  }
  await fs.chmod(absoluteTargetPath, 0o600);
  if (((await fs.stat(absoluteTargetPath)).mode & 0o777) !== 0o600) {
    throw new Error("Restored credential file permissions could not be restricted.");
  }
}

function isSensitiveCredentialFile(manifestRelativePath: string): boolean {
  const normalized = manifestRelativePath.replace(/\\/g, "/");
  if (normalized === ".env" || normalized.endsWith("/.env")) {
    return true;
  }
  if (normalized.startsWith("config/") && normalized.endsWith(".json")) {
    return true;
  }
  return false;
}
