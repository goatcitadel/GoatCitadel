import fs from "node:fs/promises";
import path from "node:path";

/** Copy an archive into a caller-owned private directory without retaining links. */
export async function materializeBackupArchive(archive: string, snapshot: string): Promise<void> {
  if (!(await fs.lstat(archive)).isDirectory()) throw new Error("Expected a regular backup archive directory.");
  await fs.cp(archive, snapshot, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (source) => {
      await assertRegularArchiveEntry(source);
      return true;
    },
  });
  // A source entry may have changed between the filter and the copy.
  await checkSnapshot(snapshot);
}

async function assertRegularArchiveEntry(filePath: string) {
  const stats = await fs.lstat(filePath);
  if (!stats.isFile() && !stats.isDirectory()) {
    throw new Error("Backup archives require regular files and directories.");
  }
  return stats;
}

async function checkSnapshot(filePath: string): Promise<void> {
  if (!(await assertRegularArchiveEntry(filePath)).isDirectory()) return;
  for (const name of await fs.readdir(filePath)) {
    await checkSnapshot(path.join(filePath, name));
  }
}

// Moved out of backup-retention-service.ts unchanged, to keep that file under the line cap.

export function ensurePathWithinRoot(targetPath: string, rootDir: string): void {
  const relative = path.relative(rootDir, targetPath);
  if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    return;
  }
  throw new Error("Path escapes allowed root");
}

interface PublishedBackupIdentity {
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
}

export async function assertStablePublishedBackupDirectory(
  backupPath: string,
  backupRoot: string,
  expected: PublishedBackupIdentity,
): Promise<PublishedBackupIdentity> {
  const before = await readPublishedBackupIdentity(backupPath);
  if (!samePublishedBackupIdentity(before, expected)) {
    throw new Error("Published backup changed before trust inspection could bind its bytes.");
  }
  const [realRoot, realBackup] = await Promise.all([fs.realpath(backupRoot), fs.realpath(backupPath)]);
  ensurePathWithinRoot(realBackup, realRoot);
  const after = await readPublishedBackupIdentity(backupPath);
  if (!samePublishedBackupIdentity(before, after)) {
    throw new Error("Published backup changed while trust inspection resolved its path.");
  }
  return after;
}

async function readPublishedBackupIdentity(backupPath: string): Promise<PublishedBackupIdentity> {
  const stats = await fs.lstat(backupPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("Published backup must be a stable directory, not a link.");
  }
  return {
    size: stats.size,
    dev: stats.dev,
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    birthtimeMs: stats.birthtimeMs,
  };
}

function samePublishedBackupIdentity(left: PublishedBackupIdentity, right: PublishedBackupIdentity): boolean {
  return (
    left.size === right.size &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.birthtimeMs === right.birthtimeMs
  );
}

/**
 * Read-free fingerprint of a published backup directory: relative path, size, mtime and ctime of every
 * entry from `lstat`, sorted by path. It never opens, parses or hashes file contents and never follows links.
 */
export async function fingerprintPublishedBackup(backupPath: string): Promise<string> {
  const rows: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      const stats = await fs.lstat(path.join(dir, entry.name));
      rows.push(`${relative}|${stats.size}|${stats.mtimeMs}|${stats.ctimeMs}`);
      if (stats.isDirectory()) await walk(path.join(dir, entry.name), `${relative}/`);
    }
  };
  await walk(backupPath, "");
  return rows.sort().join("\n");
}
