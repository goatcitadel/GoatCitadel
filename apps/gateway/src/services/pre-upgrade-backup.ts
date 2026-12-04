import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { snapshotSqliteDatabaseFile } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../config.js";
import { attachOperatorSummary } from "../startup-errors.js";
import { digestBackupFile } from "./backup-file-digest.js";
import { BackupRetentionService, verifyBackupOffline } from "./backup-retention-service.js";
import { PRE_UPGRADE_BACKUP_PREFIX, resolveBackupDirectory } from "./backup-paths.js";
import { MAX_RELEASE_MANIFEST_BYTES } from "./runtime-release-trust-filesystem.js";
import { STARTED_BUILD_MARKER_FILE, UPGRADE_BACKUP_RECORD_FILE } from "./upgrade-backup-files.js";

/**
 * Backs up a packaged install's data before a newly installed build first opens its database.
 *
 * Opening storage runs every pending migration, each committed on its own, and an older build
 * refuses a database with versions it doesn't know. Without a copy taken first, a migration that
 * fails partway leaves no way back. The backup uses the ordinary backup format, so the offline
 * restore command can put it back.
 */

export { PRE_UPGRADE_BACKUP_PREFIX } from "./backup-paths.js";
/** The startup phase the backup runs in, before storage opens. */
export const PRE_UPGRADE_BACKUP_PHASE = "pre_upgrade_backup";
/** Upgrade backups kept on disk; older ones are removed after a new one is written. */
export const PRE_UPGRADE_BACKUP_KEEP = 3;
const MARKER_FILE = STARTED_BUILD_MARKER_FILE;
const RECORD_FILE = UPGRADE_BACKUP_RECORD_FILE;
const BACKUP_NAME_PATTERN = /^pre-upgrade-[a-z0-9._-]+$/u;
const BACKUP_FOLDER_SUFFIX = ".backup";
const RETAINED_WINDOWS_BUILD_PATTERN = /^\d+\.\d+\.\d+(?:[-.][0-9a-z.-]+)?-[a-f0-9]{40}$/iu;
const RETAINED_WINDOWS_BUILD_LIMIT = 3;
const BUILD_NAME_PART_MAX = 32;

/** A packaged build: its full identity, and a short form of it for backup folder names. */
interface PackagedBuild {
  /** `<version>-<commit>`, as the release manifest gives them, never shortened. */
  id: string;
  /** At most 32 characters, ending with the commit. */
  namePart: string;
}

/**
 * The upgrade backups this runtime made, kept beside its data. Installs under one user account share
 * the backup folder, so only backups listed here are reused, pruned or cleaned up, and a replaced
 * data folder starts with no record and gets a fresh backup.
 */
interface UpgradeBackupRecord {
  /**
   * Newest first. A superseded backup was taken before an offline restore replaced the data, so it
   * is never reused; it is still kept and pruned like the others.
   */
  backups: {
    build: string;
    fromBuild?: string;
    name: string;
    createdAtMs: number;
    dataGeneration?: string;
    manifestSha256?: string;
    superseded?: boolean;
  }[];
  /** The backup being written; a start cut off partway leaves its staging folder behind. */
  pending?: string;
}

interface StartedBuild {
  build?: string;
  startedAtMs: number;
  dataGeneration?: string;
}

export type PreUpgradeBackupOutcome =
  | { status: "not_packaged" }
  | { status: "same_build"; build: string }
  | { status: "fresh_install"; build: string }
  | { status: "already_backed_up"; build: string; backupPath: string }
  | { status: "backed_up"; build: string; previousBuild?: string; backupPath: string };

export interface PreUpgradeBackupOptions {
  /** The packaged app folder holding `release-manifest.json`. Defaults to `GOATCITADEL_APP_DIR`. */
  appDir?: string;
  /** Installer preflight runs while the outgoing payload is still installed here. */
  outgoingAppDir?: string;
  rollbackBackupName?: string;
  now?: () => Date;
  /** Writes one backup under the given name. Defaults to the backup service with an offline SQLite snapshot. */
  createBackup?: (name: string) => Promise<{ outputPath: string }>;
}

/** The release manifest is there but cannot be used, so the starting build is unknown. */
export class ReleaseManifestError extends Error {
  public constructor(manifestPath: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `GoatCitadel could not read its release manifest (${manifestPath}), so it cannot tell which build is starting and stopped before changing the database. ` +
        `${reason} Reinstall GoatCitadel and try again.`,
      { cause },
    );
    this.name = "ReleaseManifestError";
    attachOperatorSummary(
      this,
      "GoatCitadel's installed files look damaged, so it stopped before changing anything. Reinstall GoatCitadel, then start it again. Open Logs for details.",
    );
  }
}

export class PreUpgradeBackupError extends Error {
  public constructor(build: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `GoatCitadel could not create and verify an upgrade backup for ${build}, so it stopped before changing the database. ` +
        `${reason} Resolve the backup error and try again.`,
      { cause },
    );
    this.name = "PreUpgradeBackupError";
    attachOperatorSummary(
      this,
      "GoatCitadel could not back up your data before upgrading, so it stopped before changing anything. Free some disk space and press Retry. Open Logs for details.",
    );
  }
}

export async function backupBeforeUpgrade(
  config: GatewayRuntimeConfig,
  options: PreUpgradeBackupOptions = {},
): Promise<PreUpgradeBackupOutcome> {
  const appDir = options.appDir ?? process.env.GOATCITADEL_APP_DIR;
  const packaged = await readPackagedBuild(appDir);
  if (!packaged || !appDir) {
    if (options.outgoingAppDir) throw new Error("The staged installer is missing its release manifest.");
    return { status: "not_packaged" };
  }
  const build = packaged.id;
  const outgoingBuild = options.outgoingAppDir ? await readPackagedBuild(options.outgoingAppDir) : undefined;
  // An earlier installer attempt may have left the outgoing build usable. It
  // can have written more data, especially if it predates started-build records.
  const outgoingStillInstalled = Boolean(options.outgoingAppDir && outgoingBuild?.id !== build);
  const started = await readStartedBuild(config);
  const previousBuild = started?.build;
  // The outgoing installer can be newer than the database after a failed start.
  const fromBuild = options.outgoingAppDir && outgoingBuild?.id === previousBuild ? previousBuild : undefined;
  if (!outgoingStillInstalled && previousBuild === build) return { status: "same_build", build };
  // A SQLite install with no database yet has nothing to lose. A Postgres database has no file to
  // look for, and dumping a new, empty one is cheap.
  if (config.assistant.database.driver !== "postgres" && !(await exists(config.dbPath))) {
    if (started || (await exists(config.dbPath + "-wal")) || (await exists(config.dbPath + "-journal"))) {
      throw new Error("The existing SQLite database is missing. Recover the database before retrying the upgrade.");
    }
    return { status: "fresh_install", build };
  }

  const backupDir = resolveBackupDirectory();
  if (options.outgoingAppDir) {
    const installerPayloadDirs = [
      path.dirname(appDir),
      options.outgoingAppDir,
      path.join(path.dirname(options.outgoingAppDir), "bin"),
    ];
    for (const payloadDir of installerPayloadDirs) {
      const relative = path.relative(payloadDir, backupDir);
      if (
        relative === "" ||
        (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))
      ) {
        throw new Error("The backup directory must be outside the installer staging and payload directories.");
      }
    }
  }
  const record = await readUpgradeBackupRecord(upgradeBackupRecordPath(config), { strict: true });
  // A start that failed after its backup must not replace that backup with a half-migrated copy.
  // Only this runtime's backup taken since its last clean start or offline restore counts: an older
  // one for the same build (from before a downgrade and reinstall) predates data a later build wrote.
  const reusable = outgoingStillInstalled
    ? undefined
    : await findReusableBackup(config, record, backupDir, build, started);
  if (reusable) return { status: "already_backed_up", build, backupPath: reusable };
  try {
    const backupPath = await writeUpgradeBackup(
      config,
      record,
      backupDir,
      packaged,
      { ...options, appDir },
      started,
      fromBuild,
    );
    return { status: "backed_up", build, ...(previousBuild ? { previousBuild } : {}), backupPath };
  } catch (error) {
    throw new PreUpgradeBackupError(build, error);
  }
}

async function writeUpgradeBackup(
  config: GatewayRuntimeConfig,
  record: UpgradeBackupRecord,
  backupDir: string,
  packaged: PackagedBuild,
  options: PreUpgradeBackupOptions,
  started?: StartedBuild,
  fromBuild?: string,
): Promise<string> {
  if (record.pending) await removeStagingFolders(backupDir, record.pending);
  const now = (options.now ?? (() => new Date()))();
  const build = packaged.id;
  // Installs share the backup folder, and the backup service replaces a backup of the same name, so
  // a random part keeps two installs upgrading in the same millisecond from overwriting each other.
  const name =
    options.rollbackBackupName ??
    `${PRE_UPGRADE_BACKUP_PREFIX}${packaged.namePart}-${formatTimestamp(now)}-${randomBytes(4).toString("hex")}`;
  if (!isUpgradeBackupName(name)) throw new Error("The generated upgrade backup name is invalid.");
  if (options.rollbackBackupName && (await exists(backupFolderPath(backupDir, name)))) {
    const existing = record.backups.find(
      (entry) =>
        entry.name === name &&
        entry.build === build &&
        entry.fromBuild === fromBuild &&
        entry.manifestSha256 &&
        backupMatchesDataGeneration(entry, started),
    );
    const folder = backupFolderPath(backupDir, name);
    if (existing && (await requireVerifiedUpgradeBackup(config, folder, backupDir, name)) === existing.manifestSha256) {
      return folder;
    }
    throw new Error("The rollback safety backup does not match this attempt. Keep it for offline recovery.");
  }
  await writeUpgradeBackupRecord(upgradeBackupRecordPath(config), { backups: record.backups, pending: name });
  const createBackup = options.createBackup ?? ((backupName: string) => createOfflineBackup(config, backupName));
  const backupPath = (await createBackup(name)).outputPath;
  // Record the folder the backup service actually wrote, so a retry finds it by the same name.
  const publishedName = path.basename(backupPath).replace(/\.backup$/u, "");
  const recordedName = isUpgradeBackupName(publishedName) ? publishedName : name;
  const manifestSha256 = await requireVerifiedUpgradeBackup(config, backupPath, backupDir, recordedName);
  const backups = [
    {
      build,
      fromBuild,
      name: recordedName,
      createdAtMs: now.getTime(),
      dataGeneration: started?.dataGeneration,
      manifestSha256,
    },
    ...record.backups.filter((entry) => entry.name !== recordedName),
  ];
  // Later attempts may already include writes from a failed migration. Keep the first recovery
  // copy for this generation even if attempts for other builds fill up the retention window.
  const firstRecoveryCopy = [...backups].reverse().find((entry) => backupMatchesDataGeneration(entry, started));
  const kept = backups.slice(0, PRE_UPGRADE_BACKUP_KEEP);
  if (firstRecoveryCopy && !kept.includes(firstRecoveryCopy)) kept[kept.length - 1] = firstRecoveryCopy;
  for (const entry of await selectRetainedBuildBackups(backups, options.outgoingAppDir ?? options.appDir)) {
    if (!kept.includes(entry)) kept.push(entry);
  }
  await writeUpgradeBackupRecord(upgradeBackupRecordPath(config), {
    backups: backups.filter((entry) => kept.includes(entry)),
  });
  for (const entry of backups.filter((entry) => !kept.includes(entry))) {
    // The new backup is safely written, so an old one that can't be removed (a file held open) must
    // not stop the start. It stays on disk and no longer counts toward this install's kept backups.
    await fs.rm(backupFolderPath(backupDir, entry.name), { recursive: true, force: true }).catch(() => undefined);
  }
  return backupPath;
}

async function selectRetainedBuildBackups(
  backups: UpgradeBackupRecord["backups"],
  installedAppDir: string | undefined,
): Promise<UpgradeBackupRecord["backups"]> {
  if (!installedAppDir || path.basename(installedAppDir) !== "app") return [];
  const store = path.join(path.dirname(installedAppDir), "runtime", "updates", "installed");
  const matching = new Map<string, UpgradeBackupRecord["backups"][number]>();
  for (const entry of backups) {
    const fromBuild = entry.fromBuild;
    if (!fromBuild || entry.superseded || !RETAINED_WINDOWS_BUILD_PATTERN.test(fromBuild) || matching.has(fromBuild)) {
      continue;
    }
    const evidence = path.join(store, fromBuild, "evidence.json");
    try {
      // This can pin a backup against pruning. It does not make the archive
      // eligible for rollback, which requires a fresh owner verification.
      const stat = await fs.lstat(evidence);
      if (!stat.isFile() || stat.size > MAX_RELEASE_MANIFEST_BYTES) continue;
      const retained = JSON.parse(await fs.readFile(evidence, "utf8"));
      if (retained?.schemaVersion !== 1 || retained.build !== fromBuild) continue;
      matching.set(fromBuild, entry);
      if (matching.size === RETAINED_WINDOWS_BUILD_LIMIT) break;
    } catch {
      // Older installs and interrupted saves can have no usable retained evidence.
      continue;
    }
  }
  return [...matching.values()];
}

export async function listRollbackBackupPairs(config: GatewayRuntimeConfig) {
  const record = await readUpgradeBackupRecord(upgradeBackupRecordPath(config), { strict: true });
  const backupDir = resolveBackupDirectory();
  const backups = [];
  for (const entry of record.backups) {
    if (!entry.fromBuild || entry.superseded || !entry.manifestSha256) continue;
    const folder = backupFolderPath(backupDir, entry.name);
    const available = await readUpgradeManifestDigest(folder).then(
      (digest) => digest === entry.manifestSha256,
      () => false,
    );
    if (!available) continue;
    backups.push({
      targetBuild: entry.fromBuild,
      successorBuild: entry.build,
      backupName: entry.name,
      restorePointAt: new Date(entry.createdAtMs).toISOString(),
    });
  }
  return { databaseDriver: config.assistant.database.driver, backups };
}

export async function verifyRollbackBackupPair(
  config: GatewayRuntimeConfig,
  targetBuild: string,
  name: string,
  resumeManifestSha256?: string,
) {
  if (config.assistant.database.driver !== "sqlite") {
    throw new Error(
      "This rollback requires a SQLite profile. PostgreSQL rollback needs an offline pg_restore transaction.",
    );
  }
  if (!RETAINED_WINDOWS_BUILD_PATTERN.test(targetBuild) || !isUpgradeBackupName(name)) {
    throw new Error("The reviewed backup identity is invalid.");
  }
  const record = await readUpgradeBackupRecord(upgradeBackupRecordPath(config), { strict: true });
  const pair = record.backups.find((entry) => entry.fromBuild === targetBuild && entry.name === name);
  const expectedDigest = pair?.manifestSha256 ?? resumeManifestSha256;
  if (!pair || !expectedDigest || (pair.superseded && !resumeManifestSha256)) {
    throw new Error("No verified backup matches the reviewed build.");
  }
  if (resumeManifestSha256 !== undefined && expectedDigest !== resumeManifestSha256) {
    throw new Error("The reviewed backup changed.");
  }
  const backupDir = resolveBackupDirectory();
  const folder = backupFolderPath(backupDir, name);
  const initialDigest = await readUpgradeManifestDigest(folder);
  if (initialDigest !== expectedDigest) throw new Error("The recorded rollback backup manifest changed.");
  const verified = await verifyBackupOffline({ filePath: folder, backupDir, upgradeConfig: config });
  if (
    !verified.verified ||
    !verified.contractVerified ||
    verified.backupId !== name ||
    verified.manifest?.files.some((file) => file.path.replaceAll("\\", "/").toLowerCase().endsWith(".dump")) ||
    initialDigest !== (await readUpgradeManifestDigest(folder))
  ) {
    throw new Error("The reviewed SQLite backup could not be verified.");
  }
  return { filePath: folder, manifestSha256: initialDigest };
}

/**
 * Records the build that started cleanly and advances the data generation on every clean start.
 * The generation invalidates earlier upgrade backups even when the system clock moves backward.
 */
export async function recordStartedBuild(
  config: GatewayRuntimeConfig,
  outcome: PreUpgradeBackupOutcome,
  now: Date = new Date(),
): Promise<void> {
  if (outcome.status === "not_packaged") return;
  try {
    await writeStartedBuildMarker(startedBuildMarkerPath(config), {
      build: outcome.build,
      startedAt: now.toISOString(),
      dataGeneration: randomUUID(),
    });
  } catch (error) {
    throw new StartedBuildRecordError(error);
  }
}

/**
 * Checks, before an offline restore changes anything, that it will be able to record itself beside
 * the database at `databasePath`. A record of upgrade backups that is there but cannot be read
 * stops the restore: its backups would stay unmarked and could be reused for the restored data
 * once it reads again.
 */
export async function checkRestoreCanBeRecorded(databasePath: string): Promise<void> {
  const dataDir = path.dirname(databasePath);
  try {
    await readUpgradeBackupRecord(path.join(dataDir, RECORD_FILE), { strict: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not read the restore's records in ${dataDir}, so the restore stopped before changing any data. ${reason}`,
      {
        cause: error,
      },
    );
  }
}

/**
 * Records that an offline restore replaced the database at `databasePath`. Upgrade backups taken
 * before now no longer match the data, so none is reused, and the next packaged start backs up
 * again whichever build last started. The restore calls this only once the restored database is in
 * place, so a restore that fails before then leaves the upgrade backup of the data it kept
 * reusable. Until it is called, the restore's unfinished-restore record keeps the Gateway from
 * starting.
 */
export async function recordDataRestored(databasePath: string, now: Date = new Date()): Promise<void> {
  const dataDir = path.dirname(databasePath);
  const recordPath = path.join(dataDir, RECORD_FILE);
  try {
    // Every backup listed so far is marked, rather than compared by time with the restore, so a
    // clock set back since a backup was taken cannot make that backup look newer than the restore.
    const record = await readUpgradeBackupRecord(recordPath, { strict: true });
    if (record.backups.some((entry) => !entry.superseded)) {
      await writeUpgradeBackupRecord(recordPath, {
        ...record,
        backups: record.backups.map((entry) => ({ ...entry, superseded: true })),
      });
    }
    await writeStartedBuildMarker(path.join(dataDir, MARKER_FILE), { restoredAt: now.toISOString() });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not record the restore in ${dataDir}. ${reason}`, { cause: error });
  }
}

async function writeStartedBuildMarker(markerPath: string, record: Record<string, string>): Promise<void> {
  const tempPath = `${markerPath}.tmp-${process.pid}`;
  try {
    await fs.mkdir(path.dirname(markerPath), { recursive: true });
    await fs.writeFile(tempPath, `${JSON.stringify(record)}\n`);
    await fs.rename(tempPath, markerPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * The started-build record dates which upgrade backups are still current, so the Gateway does not
 * accept changes without it: a later retry of an upgrade would reuse a backup that misses them.
 */
export class StartedBuildRecordError extends Error {
  public constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`GoatCitadel could not record that this build started, so it stopped before accepting changes. ${reason}`, {
      cause,
    });
    this.name = "StartedBuildRecordError";
    attachOperatorSummary(
      this,
      "GoatCitadel could not save a file in its data folder, so it stopped before accepting changes. Check that the data folder has free space and can be written to, then press Retry. Open Logs for details.",
    );
  }
}

async function createOfflineBackup(config: GatewayRuntimeConfig, name: string): Promise<{ outputPath: string }> {
  // Storage is not open yet, so the SQLite copy is taken straight from the file, read-only.
  const storage = {
    createSqliteSnapshot: (destinationPath: string) => snapshotSqliteDatabaseFile(config.dbPath, destinationPath),
  };
  const service = new BackupRetentionService({ storage: storage as never, config });
  return await service.createBackup({ name, recordEmptySqliteLogs: true });
}

/**
 * Reads the packaged build from its release manifest. Only a missing manifest means a source
 * checkout; one that is there but unusable throws, because skipping the backup on a damaged
 * install would let migrations run with nothing to go back to.
 */
async function readPackagedBuild(appDir: string | undefined): Promise<PackagedBuild | undefined> {
  if (!appDir?.trim()) return undefined;
  const manifestPath = path.join(path.resolve(appDir), "release-manifest.json");
  try {
    const stat = await fs.stat(manifestPath);
    if (!stat.isFile()) throw new Error("It is not a file.");
    if (stat.size > MAX_RELEASE_MANIFEST_BYTES) {
      throw new Error(`It is ${stat.size} bytes, over the ${MAX_RELEASE_MANIFEST_BYTES}-byte limit.`);
    }
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
      version?: unknown;
      sourceCommit?: unknown;
      source?: { commit?: unknown };
    } | null;
    if (!manifest || typeof manifest !== "object") throw new Error("It does not hold a JSON object.");
    const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
    const sourceCommit = typeof manifest.sourceCommit === "string" ? manifest.sourceCommit.trim() : "";
    const nestedCommit = typeof manifest.source?.commit === "string" ? manifest.source.commit.trim() : "";
    const commit = sourceCommit || nestedCommit;
    if (!version || !commit) throw new Error("It does not identify the release version and source commit.");
    return { id: `${version}-${commit}`, namePart: buildNamePart(version, commit.slice(0, 12)) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ReleaseManifestError(manifestPath, error);
  }
}

async function readStartedBuild(config: GatewayRuntimeConfig): Promise<StartedBuild | undefined> {
  const markerPath = startedBuildMarkerPath(config);
  try {
    const marker = JSON.parse(await fs.readFile(markerPath, "utf8")) as {
      build?: unknown;
      startedAt?: unknown;
      restoredAt?: unknown;
      dataGeneration?: unknown;
    } | null;
    if (!marker || typeof marker !== "object") throw new Error("It does not hold a JSON object.");
    if (marker.restoredAt !== undefined) {
      // A restore replaced the data since any build last started, so no build counts as started.
      // The restore marked every backup listed before it as superseded, so any other backup was taken
      // of the restored data, whatever the clock said then or since; the restore time is not compared.
      return { startedAtMs: Number.NEGATIVE_INFINITY };
    }
    if (typeof marker.build !== "string" || !marker.build.trim()) throw new Error("The build identity is missing.");
    const startedAtMs = typeof marker.startedAt === "string" ? Date.parse(marker.startedAt) : Number.NaN;
    if (!Number.isFinite(startedAtMs)) throw new Error("The clean-start timestamp is invalid.");
    if (marker.dataGeneration !== undefined && (typeof marker.dataGeneration !== "string" || !marker.dataGeneration)) {
      throw new Error("The data generation is invalid.");
    }
    return {
      build: marker.build,
      startedAtMs,
      dataGeneration: typeof marker.dataGeneration === "string" ? marker.dataGeneration : undefined,
    };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw unreadableUpgradeStateError("started-build marker", markerPath, cause);
  }
}

function startedBuildMarkerPath(config: GatewayRuntimeConfig): string {
  return path.join(path.dirname(config.dbPath), MARKER_FILE);
}

function upgradeBackupRecordPath(config: GatewayRuntimeConfig): string {
  return path.join(path.dirname(config.dbPath), RECORD_FILE);
}

/**
 * A missing or unreadable record lists nothing, so nothing is reused or removed. With `strict`, only
 * a missing record lists nothing and an unreadable one throws.
 */
async function readUpgradeBackupRecord(
  recordPath: string,
  options: { strict?: boolean } = {},
): Promise<UpgradeBackupRecord> {
  let raw: { backups?: unknown; pending?: unknown } | null;
  try {
    raw = JSON.parse(await fs.readFile(recordPath, "utf8")) as typeof raw;
  } catch (error) {
    if (!options.strict || (error as NodeJS.ErrnoException).code === "ENOENT") return { backups: [] };
    throw unreadableUpgradeStateError("upgrade backup record", recordPath, error);
  }
  if (!raw || !Array.isArray(raw.backups) || (raw.pending !== undefined && !isUpgradeBackupName(raw.pending))) {
    if (options.strict)
      throw unreadableUpgradeStateError("upgrade backup record", recordPath, new Error("Its backup list is invalid."));
    return { backups: [] };
  }
  const backups = (raw.backups as Record<string, unknown>[]).flatMap((entry) => {
    const createdAtMs = typeof entry?.createdAt === "string" ? Date.parse(entry.createdAt) : Number.NaN;
    if (
      typeof entry?.build !== "string" ||
      !entry.build.trim() ||
      (entry.fromBuild !== undefined && (typeof entry.fromBuild !== "string" || !entry.fromBuild.trim())) ||
      !isUpgradeBackupName(entry.name) ||
      !Number.isFinite(createdAtMs) ||
      (entry.dataGeneration !== undefined && (typeof entry.dataGeneration !== "string" || !entry.dataGeneration)) ||
      (entry.superseded !== undefined && typeof entry.superseded !== "boolean") ||
      (entry.manifestSha256 !== undefined &&
        (typeof entry.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(entry.manifestSha256)))
    ) {
      if (options.strict)
        throw unreadableUpgradeStateError("upgrade backup record", recordPath, new Error("A backup entry is invalid."));
      return [];
    }
    return [
      {
        build: entry.build,
        ...(typeof entry.fromBuild === "string" ? { fromBuild: entry.fromBuild } : {}),
        name: entry.name,
        createdAtMs,
        ...(typeof entry.dataGeneration === "string" ? { dataGeneration: entry.dataGeneration } : {}),
        ...(typeof entry.manifestSha256 === "string" ? { manifestSha256: entry.manifestSha256 } : {}),
        ...(entry.superseded === true ? { superseded: true } : {}),
      },
    ];
  });
  return { backups, ...(isUpgradeBackupName(raw.pending) ? { pending: raw.pending } : {}) };
}

function unreadableUpgradeStateError(kind: string, filePath: string, cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return attachOperatorSummary(
    new Error(`The ${kind} ${filePath} could not be read (${reason}).`, { cause }),
    "GoatCitadel stopped before upgrading because it could not read its upgrade backup history. Open Logs for details before retrying.",
  );
}

async function writeUpgradeBackupRecord(recordPath: string, record: UpgradeBackupRecord): Promise<void> {
  const tempPath = `${recordPath}.tmp-${process.pid}`;
  const backups = record.backups.map((entry) => ({
    build: entry.build,
    ...(entry.fromBuild ? { fromBuild: entry.fromBuild } : {}),
    name: entry.name,
    createdAt: new Date(entry.createdAtMs).toISOString(),
    ...(entry.dataGeneration ? { dataGeneration: entry.dataGeneration } : {}),
    ...(entry.manifestSha256 ? { manifestSha256: entry.manifestSha256 } : {}),
    ...(entry.superseded ? { superseded: true } : {}),
  }));
  await fs.mkdir(path.dirname(recordPath), { recursive: true });
  await fs.writeFile(
    tempPath,
    `${JSON.stringify({ backups, ...(record.pending ? { pending: record.pending } : {}) })}\n`,
  );
  await fs.rename(tempPath, recordPath);
}

async function findReusableBackup(
  config: GatewayRuntimeConfig,
  record: UpgradeBackupRecord,
  backupDir: string,
  build: string,
  started: StartedBuild | undefined,
): Promise<string | undefined> {
  const candidate = record.backups.find(
    (entry) => entry.build === build && backupMatchesDataGeneration(entry, started),
  );
  if (!candidate) return undefined;
  const folder = backupFolderPath(backupDir, candidate.name);
  try {
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory()) throw new Error("The recorded path is not a backup directory.");
    await requireVerifiedUpgradeBackup(config, folder, backupDir, candidate.name);
  } catch (cause) {
    throw attachOperatorSummary(
      new Error(
        `The recorded pre-upgrade backup at ${folder} could not be verified. Recover the original backup before retrying this upgrade.`,
        { cause },
      ),
      "GoatCitadel stopped before upgrading because it could not verify its existing backup. Recover the original backup before retrying.",
    );
  }
  return folder;
}

async function requireVerifiedUpgradeBackup(
  config: GatewayRuntimeConfig,
  filePath: string,
  backupDir: string,
  backupId: string,
): Promise<string> {
  const manifestSha256 = await readUpgradeManifestDigest(filePath);
  const verification = await verifyBackupOffline({ filePath, backupDir, upgradeConfig: config });
  if (!verification.verified || !verification.contractVerified || verification.backupId !== backupId) {
    const detail = verification.issues[0]?.message ?? verification.contractCoverage.reasons.join(", ");
    throw new Error(`The backup did not verify against the GoatCitadel backup contract.${detail ? " " + detail : ""}`);
  }
  if (manifestSha256 !== (await readUpgradeManifestDigest(filePath))) {
    throw new Error("The backup manifest changed during verification.");
  }
  return manifestSha256;
}

async function readUpgradeManifestDigest(folder: string): Promise<string> {
  const manifestPath = path.join(folder, "manifest.json");
  const folderStat = await fs.lstat(folder);
  const manifestStat = await fs.lstat(manifestPath);
  if (!folderStat.isDirectory() || !manifestStat.isFile() || manifestStat.size > MAX_RELEASE_MANIFEST_BYTES) {
    throw new Error("Invalid upgrade backup manifest.");
  }
  return (await digestBackupFile(manifestPath)).sha256;
}

function backupMatchesDataGeneration(entry: UpgradeBackupRecord["backups"][number], started?: StartedBuild): boolean {
  if (entry.superseded) return false;
  return entry.dataGeneration !== undefined || started?.dataGeneration !== undefined
    ? entry.dataGeneration === started?.dataGeneration
    : entry.createdAtMs > (started?.startedAtMs ?? 0);
}

/** The backup service cleans up its staging folder only while the process lives. */
async function removeStagingFolders(backupDir: string, name: string): Promise<void> {
  const stagingPrefix = `${name}${BACKUP_FOLDER_SUFFIX}.tmp-`;
  const entries = await fs.readdir(backupDir).catch(() => [] as string[]);
  for (const entry of entries.filter((candidate) => candidate.startsWith(stagingPrefix))) {
    await fs.rm(path.join(backupDir, entry), { recursive: true, force: true });
  }
}

function backupFolderPath(backupDir: string, name: string): string {
  return path.join(backupDir, `${name}${BACKUP_FOLDER_SUFFIX}`);
}

function isUpgradeBackupName(value: unknown): value is string {
  return typeof value === "string" && BACKUP_NAME_PATTERN.test(value) && !value.includes("..");
}

/**
 * Backup names allow only lowercase letters, digits, dots, dashes and underscores, and the backup
 * service cuts them at 80 characters and merges repeated dashes. A build part of at most 32
 * characters, with no dash at either end, keeps the whole upgrade backup name (73 at most) as the
 * service saves it. The version is shortened first, so the name always keeps the commit.
 */
function buildNamePart(version: string, commit: string): string {
  const commitPart = toNamePart(commit).slice(0, 12).replace(/-+$/u, "");
  const versionRoom = BUILD_NAME_PART_MAX - commitPart.length - 1;
  const versionPart = toNamePart(version).slice(0, versionRoom).replace(/-+$/u, "");
  return [versionPart, commitPart].filter(Boolean).join("-") || "build";
}

function toNamePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** `20261130t120000123z`, to the millisecond. */
function formatTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, "").toLowerCase();
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
