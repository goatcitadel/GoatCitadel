import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SQLITE_RESTORE_PUBLISHED_MARKER,
  SQLITE_RESTORE_RECOVERY_DIRECTORY,
  syncDirectory,
} from "../unfinished-restore.js";
import { ensurePathWithinRoot } from "./backup-published-identity.js";

/** Puts an offline restore's SQLite databases in place, all of each family or none of it. */

export const SQLITE_RESTORE_FAMILY_SUFFIXES = ["-wal", "-shm", "-journal", ""] as const;

/** Normalize a private archive copy, never the old destination main/journal set. */
export function normalizeSqliteRestoreSource(databasePath: string): void {
  const db = new DatabaseSync(databasePath);
  try {
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy !== 0 || db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
      throw new Error("Backup SQLite state could not be normalized to a standalone database.");
    }
  } finally {
    db.close();
  }
  validateStandaloneSqliteRestore(databasePath);
}

function validateStandaloneSqliteRestore(databasePath: string): void {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get() !== undefined
    ) {
      throw new Error("Restored SQLite database failed standalone integrity validation.");
    }
  } finally {
    db.close();
  }
}

/** A failed publish could not put every old database file back; the recovery folder holds the rest. */
export class SqliteRestoreRecoveryError extends AggregateError {
  public constructor(errors: unknown[], recoveryRoot: string, cause: unknown) {
    super(errors, `SQLite restore rollback needs operator recovery: ${recoveryRoot}`, { cause });
    this.name = "SqliteRestoreRecoveryError";
  }
}

/** The restored databases are in place, and only removing the old ones failed. */
export function isCommittedSqliteRestoreError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { mutationCommitted?: unknown }).mutationCommitted === true
  );
}

/**
 * Operators must still stop the runtime. The private directory excludes competing SQLite publication and retains the complete
 * old database families until publication validates; it is deliberately retained if rollback cannot finish.
 */
export async function publishSqliteRestoreFamilies(
  payloadDir: string,
  runtimeRoot: string,
  sqlitePaths: readonly string[],
): Promise<void> {
  if (sqlitePaths.length === 0) return;
  const recoveryRoot = path.join(runtimeRoot, SQLITE_RESTORE_RECOVERY_DIRECTORY);
  ensurePathWithinRoot(recoveryRoot, runtimeRoot);

  await fs.mkdir(runtimeRoot, { recursive: true });
  // No recursive mkdir: an interrupted restore or another restore owner must fail closed, never be overwritten.
  await fs.mkdir(recoveryRoot, { mode: 0o700 });
  const moved: Array<{ target: string; retained: string }> = [];
  const published: string[] = [];
  try {
    const prior: Array<{ target: string; retained: string }> = [];
    for (const relativePath of sqlitePaths) {
      for (const suffix of SQLITE_RESTORE_FAMILY_SUFFIXES) {
        const target = path.resolve(runtimeRoot, relativePath + suffix);
        const retained = path.resolve(recoveryRoot, relativePath + suffix);
        ensurePathWithinRoot(target, runtimeRoot);
        ensurePathWithinRoot(retained, recoveryRoot);
        const stats = await fs.lstat(target).catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
          throw error;
        });
        if (!stats) continue;
        if (!stats.isFile()) throw new Error("SQLite restore destination family must contain only regular files.");
        prior.push({ target, retained });
      }
    }
    for (const item of prior) {
      await fs.mkdir(path.dirname(item.retained), { recursive: true });
      await fs.rename(item.target, item.retained);
      moved.push(item);
    }
    for (const relativePath of sqlitePaths) {
      const target = path.resolve(runtimeRoot, relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      // Record before copying: a failed copy can leave a partial file which rollback must remove.
      published.push(target);
      await fs.copyFile(path.resolve(payloadDir, relativePath), target, fsSync.constants.COPYFILE_EXCL);
      validateStandaloneSqliteRestore(target);
      // On disk before the old files may go: a power cut must not lose both.
      await syncFile(target);
      await syncDirectory(path.dirname(target));
    }
    // If the folder outlives this, for example because a file in it is held open, the marker tells
    // whoever finds it that the restored databases are in place, so the old files must not go back.
    // Nothing is deleted until it is on disk, and a marker that fails is undone with the publish: a
    // folder without it is described as old files to move back, safe only while all are there.
    await writePublishedMarker(recoveryRoot);
  } catch (cause) {
    // A marker that cannot be taken back means the restored databases, which were all written
    // before it, stay in place, as it says.
    const markerError = await removePublishedMarker(recoveryRoot);
    if (markerError) {
      throw Object.assign(
        new Error(
          `SQLite restore completed, but marking its recovery folder failed and the mark could not be taken back: ${recoveryRoot}`,
          { cause: new AggregateError([cause, markerError], String(cause)) },
        ),
        { mutationCommitted: true },
      );
    }
    const rollbackErrors: unknown[] = [];
    for (const target of published.reverse()) {
      await fs.rm(target, { force: true }).catch((error: unknown) => {
        rollbackErrors.push(error);
      });
    }
    // Do not split more of the retained family after rollback fails; leave the remainder together for recovery.
    if (rollbackErrors.length === 0) {
      for (const item of moved.reverse()) {
        try {
          await fs.rename(item.retained, item.target);
        } catch (error) {
          rollbackErrors.push(error);
          break;
        }
      }
    }
    if (rollbackErrors.length > 0) {
      throw new SqliteRestoreRecoveryError([cause, ...rollbackErrors], recoveryRoot, cause);
    }
    try {
      await fs.rm(recoveryRoot, { recursive: true, force: true });
    } catch (cleanupError) {
      // The publish failure stays first; the folder left behind still blocks the next start.
      throw new AggregateError(
        [cause, cleanupError],
        `${errorMessage(cause)} Every database file from before the restore was put back, but its recovery folder ${recoveryRoot} could not be removed: ${errorMessage(cleanupError)}`,
        { cause: cleanupError },
      );
    }
    throw cause;
  }
  try {
    // The marker goes last, so it stays for as long as anything else does.
    for (const entry of await fs.readdir(recoveryRoot)) {
      if (entry === SQLITE_RESTORE_PUBLISHED_MARKER) continue;
      await fs.rm(path.join(recoveryRoot, entry), { recursive: true, force: true });
    }
    await fs.rm(recoveryRoot, { recursive: true, force: true });
  } catch (cause) {
    throw Object.assign(
      new Error(`SQLite restore completed but retained recovery files need cleanup: ${recoveryRoot}`, { cause }),
      {
        mutationCommitted: true,
      },
    );
  }
}

/**
 * Written aside, flushed, then renamed into place and the folder flushed, so the marker is seen
 * only once it is whole. Never replaces a retained file of the same name.
 */
async function writePublishedMarker(recoveryRoot: string): Promise<void> {
  const markerPath = path.join(recoveryRoot, SQLITE_RESTORE_PUBLISHED_MARKER);
  const file = await fs.open(`${markerPath}.tmp`, "wx");
  try {
    await file.writeFile(`${JSON.stringify({ publishedAt: new Date().toISOString() })}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  const existing = await fs.lstat(markerPath).catch(() => undefined);
  if (existing) throw new Error(`${markerPath} already exists in the recovery folder.`);
  await fs.rename(`${markerPath}.tmp`, markerPath);
  await syncDirectory(recoveryRoot);
}

/**
 * Takes back a marker, whole or half written. Returns why, only when the marker itself is still
 * there; a half-written one aside never reads as a mark, and the rollback removes the folder.
 */
async function removePublishedMarker(recoveryRoot: string): Promise<unknown> {
  const markerPath = path.join(recoveryRoot, SQLITE_RESTORE_PUBLISHED_MARKER);
  try {
    await fs.rm(markerPath, { force: true });
    return undefined;
  } catch (error) {
    const left = await fs.lstat(markerPath).then(
      () => true,
      () => false,
    );
    return left ? error : undefined;
  }
}

async function syncFile(filePath: string): Promise<void> {
  const file = await fs.open(filePath, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/**
 * Throws unless the restored SQLite database at `databasePath` opens and passes SQLite's integrity
 * check, which a copy cut off partway fails. An empty file fails too: SQLite reads it as a valid
 * empty database, but a copy cut off before its first byte leaves one, and no restored copy is
 * empty. One that is not there passes: nothing was copied over it.
 */
export function checkSqliteDatabaseIntact(databasePath: string): void {
  if (!fsSync.existsSync(databasePath)) return;
  if (fsSync.statSync(databasePath).size === 0) throw new Error("It is empty.");
  // Opened for writing, as the Gateway does, so a database in WAL mode opens without its side files.
  const db = new DatabaseSync(databasePath);
  try {
    const result = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
    if (result !== "ok") throw new Error(`It failed SQLite's integrity check (${String(result)}).`);
  } finally {
    db.close();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
