import fs from "node:fs/promises";
import path from "node:path";
import { RESTORE_LOCK_DIRECTORY } from "./restore-lock.js";
import { digestBackupFile } from "./services/backup-file-digest.js";
import { attachOperatorSummary } from "./startup-errors.js";

/**
 * Keeps the Gateway from opening data that an offline restore left half done.
 *
 * The restore lock holds only while the restore's process runs. Before a restore changes anything,
 * it also writes this record, which outlives a restore that was killed. The restore removes it once
 * the restored databases are in place and recorded as restored beside them, or once a failure is
 * known to have changed nothing; a failure after the restore began copying files leaves it, even
 * when no database was replaced. While the record is there the Gateway does not start, and nor does it
 * while the SQLite publish's recovery folder is left behind.
 *
 * The record names the databases the restore was replacing, how each looked before it began, and
 * the SHA-256 each has once its restored copy is complete. Clearing the record accepts a database
 * that is still the file the restore found, which keeps its upgrade backups reusable, or one that is
 * the complete restored copy, which is recorded as restored: that costs at most one extra upgrade
 * backup, where leaving it unmarked could let a backup of the data from before the restore be reused
 * for the restored data. Anything else may be a copy cut off partway, which SQLite's own checks do
 * not always catch, so clearing refuses it and the restore must be run again.
 *
 * A record that cannot be read says nothing of which databases its restore was replacing, and
 * nothing later can find out. A restore after it carries that unknown along, and once it finishes it
 * leaves a record that names no database, so the Gateway stays stopped until the operator has
 * checked the data and deleted the record.
 */

/** Kept in the restore lock folder, which a restore never copies from an archive. */
export const UNFINISHED_RESTORE_FILE = "unfinished-restore.json";
/** Holds the database files a restore is replacing until the restored ones are in place. */
export const SQLITE_RESTORE_RECOVERY_DIRECTORY = ".goatcitadel-sqlite-restore";
/** Written in the recovery folder once the restored databases are in place, before it is removed. */
export const SQLITE_RESTORE_PUBLISHED_MARKER = "restored-databases-in-place.json";
export const CLEAR_PENDING_RESTORE_COMMAND = "goatcitadel admin backup restore --clear-pending --confirm";
const RENAME_ATTEMPTS = 5;
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Enough to tell a database file the restore replaced from the one it found. The restore copies a
 * new file into place, so its file id, size or modified time differs; a file moved away and back
 * keeps all three.
 */
interface DatabaseFingerprint {
  ino: string;
  size: string;
  mtimeNs: string;
}

interface UnfinishedRestoreRecord {
  startedAt?: string;
  /** The `--file` the restore was given, so the operator can run it again. */
  backup?: string;
  /** Relative to the runtime root, with forward slashes. */
  databases: string[];
  /** How each database file looked before the first unfinished restore began, by relative path. */
  before: Record<string, DatabaseFingerprint>;
  /**
   * By relative path, the SHA-256 of each complete restored copy a restore was writing; one per
   * unfinished restore that named the database.
   */
  restored: Record<string, string[]>;
  /** The record is there but cannot be read, so which databases it named is unknown. */
  unreadable?: true;
  /** An earlier restore's record could not be read, so which databases that one named is unknown. */
  followsUnreadable?: true;
}

/**
 * Left once a restore after a record that could not be read has finished: it names no database, so
 * it reads as a record that cannot be read, and nothing clears it on a guess.
 */
const NO_KNOWN_DATABASES_RECORD = `${JSON.stringify({ databasesUnknown: true })}\n`;

/** Where each database the record names stands now, as absolute paths. */
export interface RestoredDatabaseStates {
  /** Still the file the restore found: its upgrade backups stay reusable. */
  unchanged: string[];
  /** A complete restored copy, or gone: recorded as restored. */
  replaced: string[];
  /** Neither, such as a copy cut off partway: nothing may be accepted. */
  uncertain: string[];
}

/** A restore that has not finished, as its record names it. */
export interface PendingRestore {
  readonly startedAt?: string;
  readonly backup?: string;
  readonly recordPath: string;
  /**
   * The record cannot be read, so `databasePaths` is empty: which databases the restore replaced
   * is unknown, and nothing may be cleared on a guess.
   */
  readonly unreadable: boolean;
  /**
   * It came after a record that could not be read, so besides `databasePaths`, which databases an
   * earlier restore replaced is unknown: neither finishing it nor clearing it may remove the record.
   */
  readonly followsUnreadable: boolean;
  /** Absolute paths of every database the restore was replacing. */
  readonly databasePaths: readonly string[];
  /** Those that changed since the restore began, or whose earlier state is not known. */
  findReplacedDatabases(): Promise<string[]>;
  /**
   * Sorts the databases by whether a clear may accept them, hashing those that changed. `except`
   * leaves out databases a restore has just published, which are complete copies.
   */
  classifyDatabases(options?: { except?: readonly string[] }): Promise<RestoredDatabaseStates>;
  /** Removes the record once each replaced database is recorded as restored. */
  finish(): Promise<void>;
  /**
   * For a restore that followed a record that could not be read, once its databases are recorded
   * as restored: leaves a record that names no database, which keeps the Gateway stopped.
   */
  keepUnknownScope(): Promise<void>;
}

/** The record a restore wrote before changing anything. */
export interface StartedRestore extends PendingRestore {
  /** For a restore that stopped having changed nothing: puts back what was there before. */
  revert(): Promise<void>;
}

/**
 * The recovery folder a SQLite publish left behind. `published`: the restored databases were in
 * place and only removing the folder failed. `empty`: it holds no files.
 */
export interface SqliteRestoreRecovery {
  path: string;
  state: "published" | "empty" | "holds_files";
}

/** The Gateway refused to start because a restore did not finish. */
export class UnfinishedRestoreError extends Error {
  public constructor(
    rootDir: string,
    pending: PendingRestore | undefined,
    recovery: SqliteRestoreRecovery | undefined,
  ) {
    super(describeUnfinishedRestore(rootDir, pending, recovery));
    this.name = "UnfinishedRestoreError";
    attachOperatorSummary(
      this,
      "A backup restore did not finish, so GoatCitadel did not start. Open Logs to see how to finish the restore or keep the data as it is, then press Retry.",
    );
  }
}

/**
 * Records that a restore from `backup` is about to replace `databasePaths`. A record left by an
 * earlier restore that did not finish is kept in its list, with how its databases looked before
 * that restore, since they may hold its data; it is put back if this restore stops having changed
 * nothing. An earlier record that cannot be read names no database, so this one says it followed
 * such a record: run to the end, it records the archive's own databases as restored and leaves a
 * record that names no database.
 */
export async function beginRestore(
  rootDir: string,
  restore: {
    backup: string;
    databasePaths: readonly string[];
    /** By absolute path, the SHA-256 each database has once its restored copy is complete. */
    restoredDigests?: Readonly<Record<string, string>>;
    now?: Date;
  },
): Promise<StartedRestore> {
  const root = path.resolve(rootDir);
  const recordPath = unfinishedRestorePath(root);
  const earlierRaw = await readRecordText(recordPath);
  const earlier = earlierRaw === undefined ? undefined : parseRecord(earlierRaw);
  const added = restore.databasePaths.map((target) => toRootRelative(root, target));
  const databases = [...new Set([...(earlier?.databases ?? []), ...added])];
  const followsUnreadable = earlier?.unreadable === true || earlier?.followsUnreadable === true;
  const before: Record<string, DatabaseFingerprint> = { ...earlier?.before };
  for (const relativePath of added) {
    // A database an earlier unfinished restore named may already hold that restore's data, and one
    // whose record cannot be read may have named any of them: either way, how the database looks
    // now is no baseline, so it counts as replaced unless this restore finishes.
    if (followsUnreadable || earlier?.databases.includes(relativePath)) continue;
    const fingerprint = await readFingerprint(path.resolve(root, relativePath));
    if (fingerprint) before[relativePath] = fingerprint;
  }
  // An earlier unfinished restore may have finished writing its own copy of a database this one
  // never reached, so each one's complete copy is kept.
  const restored: Record<string, string[]> = { ...earlier?.restored };
  for (const [target, digest] of Object.entries(restore.restoredDigests ?? {})) {
    const relativePath = toRootRelative(root, target);
    restored[relativePath] = [...new Set([...(restored[relativePath] ?? []), digest])];
  }
  const record: UnfinishedRestoreRecord = {
    startedAt: (restore.now ?? new Date()).toISOString(),
    backup: restore.backup,
    databases,
    before,
    restored,
    ...(followsUnreadable ? { followsUnreadable: true as const } : {}),
  };
  const revert = () => (earlierRaw === undefined ? removeRecord(recordPath) : writeRecordText(recordPath, earlierRaw));
  try {
    await writeRecordText(recordPath, `${JSON.stringify(record)}\n`);
  } catch (error) {
    // The rename may have landed before flushing its folder failed, so the record is taken back.
    const until = followsUnreadable
      ? `you check the data, then delete ${recordPath} yourself: an earlier restore's record cannot say which databases it replaced`
      : `${CLEAR_PENDING_RESTORE_COMMAND} clears it`;
    const leftNote = await revert().then(
      () => "",
      () => ` Its record may still be there, which keeps GoatCitadel from starting until ${until}.`,
    );
    throw new Error(
      `Could not record the restore in ${recordPath}, so the restore stopped before changing any data. ${errorMessage(error)}${leftNote}`,
      { cause: error },
    );
  }
  return { ...pendingRestore(root, recordPath, record), revert };
}

/** The restore that did not finish under `rootDir`, if its record is there. */
export async function findPendingRestore(rootDir: string): Promise<PendingRestore | undefined> {
  const root = path.resolve(rootDir);
  const recordPath = unfinishedRestorePath(root);
  const raw = await readRecordText(recordPath);
  return raw === undefined ? undefined : pendingRestore(root, recordPath, parseRecord(raw));
}

/** The recovery folder a SQLite publish left behind, if there is one. */
export async function findSqliteRestoreRecovery(rootDir: string): Promise<SqliteRestoreRecovery | undefined> {
  const recoveryPath = path.join(path.resolve(rootDir), SQLITE_RESTORE_RECOVERY_DIRECTORY);
  try {
    await fs.lstat(recoveryPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const marker = await fs.lstat(path.join(recoveryPath, SQLITE_RESTORE_PUBLISHED_MARKER)).catch(() => undefined);
  if (marker?.isFile()) return { path: recoveryPath, state: "published" };
  return { path: recoveryPath, state: (await holdsFiles(recoveryPath)) ? "holds_files" : "empty" };
}

/** What the recovery folder left by a restore holds, and how to put it right. */
export function describeSqliteRestoreRecovery(rootDir: string, recovery: SqliteRestoreRecovery): string {
  if (recovery.state === "published") {
    return (
      `It left ${recovery.path}, which holds the database files from before it; the restored databases are in place. ` +
      "Delete the folder, moving it elsewhere first if you want to keep the old files."
    );
  }
  if (recovery.state === "empty") return `It left ${recovery.path}, which holds no files. Delete the folder.`;
  return (
    `It left ${recovery.path}, which holds the database files from before it. ` +
    `Move the files in it back to the same places under ${path.resolve(rootDir)}, replacing any there, then delete the folder.`
  );
}

/**
 * Throws {@link UnfinishedRestoreError} while a restore that did not finish has left its record or
 * the SQLite recovery folder under `rootDir`. Call it once no live restore holds the lock.
 */
export async function assertNoUnfinishedRestore(rootDir: string): Promise<void> {
  const recovery = await findSqliteRestoreRecovery(rootDir);
  const pending = await findPendingRestore(rootDir);
  if (pending || recovery) throw new UnfinishedRestoreError(rootDir, pending, recovery);
}

function describeUnfinishedRestore(
  rootDir: string,
  pending: PendingRestore | undefined,
  recovery: SqliteRestoreRecovery | undefined,
): string {
  if (!pending) {
    // Only the recovery folder is left, so whether the restore finished depends on what it holds.
    const tail =
      recovery?.state === "holds_files"
        ? "Then start GoatCitadel again, and run the restore again if you still want it."
        : "Then start GoatCitadel again.";
    return [
      "An offline restore left its SQLite recovery folder behind, so GoatCitadel stopped before opening the data.",
      ...(recovery ? [describeSqliteRestoreRecovery(rootDir, recovery)] : []),
      tail,
    ].join(" ");
  }
  const from = pending.backup ? ` of ${pending.backup}` : "";
  const started = pending.startedAt ? `, started ${pending.startedAt},` : "";
  const head = `An offline restore${from}${started} did not finish, so GoatCitadel stopped before opening data the restore may have changed only partly.`;
  const folder = recovery ? [describeSqliteRestoreRecovery(rootDir, recovery)] : [];
  const run = recovery ? "Then run" : "Run";
  if (pending.unreadable) {
    return [
      head,
      ...folder,
      `${run} the restore again if you still want it. Its record, ${pending.recordPath}, cannot say which databases it replaced, so neither a restore nor ${CLEAR_PENDING_RESTORE_COMMAND} will remove it: ` +
        "check the data, then delete that record yourself; that marks no upgrade backup as out of date.",
    ].join(" ");
  }
  if (pending.followsUnreadable) {
    return [
      head,
      ...folder,
      `${run} the restore again to finish it (${rerunCommand(pending.backup)}). ` +
        `It followed an earlier restore whose record cannot say which databases it replaced, so once it has finished, check the data, then delete ${pending.recordPath} yourself; ` +
        "that marks no upgrade backup as out of date.",
    ].join(" ");
  }
  return [
    head,
    ...folder,
    `${run} the restore again to finish it (${rerunCommand(pending.backup)}), or run ${CLEAR_PENDING_RESTORE_COMMAND} to keep the data as it is now. ` +
      "Either way, the next start of a packaged build backs up any database the restore replaced before changing it.",
  ].join(" ");
}

/**
 * A name a shell would split or misread inside double quotes is not put in a command line to copy:
 * a quote, a backtick, a dollar sign, a line break, two backslashes in a row, which Bash reads as
 * one, or a backslash at the end, which escapes the closing quote. Tab completion ends a backup
 * folder's name with one on Windows.
 */
function rerunCommand(backup: string | undefined): string {
  if (!backup) return "the same restore command";
  if (/["`$\r\n]|\\\\|\\$/u.test(backup)) {
    return `the same restore command, with the --file value it was given: ${backup}`;
  }
  return `goatcitadel admin backup restore --file "${backup}" --confirm`;
}

function pendingRestore(root: string, recordPath: string, record: UnfinishedRestoreRecord): PendingRestore {
  return {
    ...(record.startedAt ? { startedAt: record.startedAt } : {}),
    ...(record.backup ? { backup: record.backup } : {}),
    recordPath,
    unreadable: record.unreadable === true,
    followsUnreadable: record.followsUnreadable === true,
    databasePaths: record.databases.map((relativePath) => path.resolve(root, relativePath)),
    findReplacedDatabases: async () => {
      const replaced: string[] = [];
      for (const relativePath of record.databases) {
        const databasePath = path.resolve(root, relativePath);
        if (!sameFingerprint(record.before[relativePath], await readFingerprint(databasePath))) {
          replaced.push(databasePath);
        }
      }
      return replaced;
    },
    classifyDatabases: (options) => classifyDatabases(root, record, options?.except ?? []),
    finish: () => removeRecord(recordPath),
    keepUnknownScope: () => writeRecordText(recordPath, NO_KNOWN_DATABASES_RECORD),
  };
}

async function classifyDatabases(
  root: string,
  record: UnfinishedRestoreRecord,
  except: readonly string[],
): Promise<RestoredDatabaseStates> {
  const skipped = new Set(except.map((databasePath) => path.resolve(root, databasePath)));
  const states: RestoredDatabaseStates = { unchanged: [], replaced: [], uncertain: [] };
  for (const relativePath of record.databases) {
    const databasePath = path.resolve(root, relativePath);
    if (skipped.has(databasePath)) continue;
    const now = await readFingerprint(databasePath);
    if (sameFingerprint(record.before[relativePath], now)) {
      states.unchanged.push(databasePath);
    } else if (!now) {
      // Nothing there to accept, so marking its backups costs at most one extra backup. A file that
      // is there but cannot be read could be a copy cut off partway, so it is not taken as gone.
      ((await isMissing(databasePath)) ? states.replaced : states.uncertain).push(databasePath);
    } else {
      const digest = await digestBackupFile(databasePath).then(
        (result) => result.sha256,
        () => undefined,
      );
      const complete = digest !== undefined && (record.restored[relativePath] ?? []).includes(digest);
      (complete ? states.replaced : states.uncertain).push(databasePath);
    }
  }
  return states;
}

async function isMissing(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** A database that cannot be read now, or was not read before, counts as replaced. */
async function readFingerprint(databasePath: string): Promise<DatabaseFingerprint | undefined> {
  try {
    const stats = await fs.stat(databasePath, { bigint: true });
    return { ino: String(stats.ino), size: String(stats.size), mtimeNs: String(stats.mtimeNs) };
  } catch {
    return undefined;
  }
}

function sameFingerprint(before: DatabaseFingerprint | undefined, now: DatabaseFingerprint | undefined): boolean {
  return (
    before !== undefined &&
    now !== undefined &&
    before.ino === now.ino &&
    before.size === now.size &&
    before.mtimeNs === now.mtimeNs
  );
}

async function holdsFiles(directory: string): Promise<boolean> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || (await holdsFiles(path.join(directory, entry.name)))) return true;
  }
  return false;
}

function unfinishedRestorePath(root: string): string {
  return path.join(root, RESTORE_LOCK_DIRECTORY, UNFINISHED_RESTORE_FILE);
}

/** A database the restore replaces always lies under the runtime root. */
function toRootRelative(root: string, target: string): string {
  const relativePath = path.relative(root, path.resolve(root, target));
  if (!isRootRelative(relativePath)) {
    throw new Error(`The restore's database ${target} is outside the runtime root ${root}.`);
  }
  return relativePath.replaceAll("\\", "/");
}

function isRootRelative(relativePath: string): boolean {
  return (
    relativePath !== "" &&
    !path.isAbsolute(relativePath) &&
    !relativePath.replaceAll("\\", "/").split("/").includes("..")
  );
}

/**
 * A record that cannot be read still blocks the start, but names no database: guessing one could
 * clear the record while a database it really named keeps backups from before the restore. The
 * record a finished restore leaves after such a record has no database list, so it reads the same.
 */
function parseRecord(raw: string): UnfinishedRestoreRecord {
  const parsed = parseJsonObject(raw);
  const listed: unknown[] | undefined = Array.isArray(parsed?.databases) ? parsed.databases : undefined;
  const databases = (listed ?? []).filter(
    (entry): entry is string => typeof entry === "string" && isRootRelative(entry),
  );
  if (!parsed || !listed || databases.length !== listed.length) {
    return { databases: [], before: {}, restored: {}, unreadable: true };
  }
  return {
    ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
    ...(typeof parsed.backup === "string" && parsed.backup ? { backup: parsed.backup } : {}),
    databases,
    before: parseFingerprints(parsed.before),
    restored: parseRestoredDigests(parsed.restored),
    ...(parsed.followsUnreadable === true ? { followsUnreadable: true as const } : {}),
  };
}

function parseFingerprints(value: unknown): Record<string, DatabaseFingerprint> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([relativePath, entry]) => {
      const fingerprint = entry as Partial<Record<keyof DatabaseFingerprint, unknown>> | null;
      return fingerprint &&
        typeof fingerprint.ino === "string" &&
        typeof fingerprint.size === "string" &&
        typeof fingerprint.mtimeNs === "string"
        ? [[relativePath, { ino: fingerprint.ino, size: fingerprint.size, mtimeNs: fingerprint.mtimeNs }]]
        : [];
    }),
  );
}

function parseRestoredDigests(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([relativePath, digests]) => [
      relativePath,
      Array.isArray(digests) ? digests.filter((digest): digest is string => typeof digest === "string") : [],
    ]),
  );
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function readRecordText(recordPath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(recordPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Written aside, flushed and renamed into place, so a restore cut off never leaves it half written. */
async function writeRecordText(recordPath: string, text: string): Promise<void> {
  const tempPath = `${recordPath}.tmp-${process.pid}`;
  await fs.mkdir(path.dirname(recordPath), { recursive: true });
  try {
    const file = await fs.open(tempPath, "w");
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await renameWithRetry(tempPath, recordPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncDirectory(path.dirname(recordPath));
}

/**
 * A file system that cannot open or flush a folder this way, as opposed to one that failed to. A
 * permission error is a failure: the folder may still take new files while refusing the flush.
 */
const DIRECTORY_SYNC_UNSUPPORTED_CODES = new Set(["EISDIR", "EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Flushes a folder's entries, so a power cut right after cannot lose a file just created or renamed
 * in it. Windows cannot open a folder this way and commits those changes with the file, so it is
 * skipped there, as is a file system that does not support it. A flush that fails, such as with an
 * I/O error, throws: whatever depends on that entry must not go ahead.
 */
export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(directory, "r");
  } catch (error) {
    if (DIRECTORY_SYNC_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!DIRECTORY_SYNC_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    await handle.close();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function removeRecord(recordPath: string): Promise<void> {
  await fs.rm(recordPath, { force: true });
}

/** Antivirus and indexers on Windows briefly hold new files open, which fails a rename. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS || !TRANSIENT_RENAME_CODES.has(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}
