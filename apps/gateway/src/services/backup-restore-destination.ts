import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ensurePathWithinRoot } from "./backup-published-identity.js";

export async function materializeRestoreArchive(archive: string, snapshot: string): Promise<void> {
  await fs.cp(archive, snapshot, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (source) => {
      const stats = await fs.lstat(source);
      if (!stats.isFile() && !stats.isDirectory()) {
        throw new Error("Backup restore requires regular archive files and directories.");
      }
      return true;
    },
  });
}

export async function assertRestoreDestination(runtimeRoot: string, target: string): Promise<void> {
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
    const regular = depth === relative.length ? stats.isFile() : stats.isDirectory();
    if (!regular || stats.isSymbolicLink()) {
      throw new Error(`Restore destination must use regular files and directories: ${current}`);
    }
    const canonical = await fs.realpath(current);
    canonicalRoot ??= canonical;
    if (path.relative(path.join(canonicalRoot, ...relative.slice(0, depth)), canonical)) {
      throw new Error(`Restore destination resolves outside its expected path: ${current}`);
    }
  }
}

export async function publishRestoredFile(
  runtimeRoot: string,
  target: string,
  source: string,
  relativePath: string,
): Promise<void> {
  await assertRestoreDestination(runtimeRoot, target);
  const directory = path.dirname(target);
  await fs.mkdir(directory, { recursive: true });
  const staging = await fs.mkdtemp(path.join(directory, ".goatcitadel-restore-"));
  const staged = path.join(staging, "file");
  try {
    await fs.copyFile(source, staged, constants.COPYFILE_EXCL);
    await restrictCredentialFilePermsIfSensitive(staged, relativePath);
    await assertRestoreDestination(runtimeRoot, target);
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
