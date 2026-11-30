import fs from "node:fs/promises";
import path from "node:path";
import { snapshotSqliteDatabaseFile } from "@goatcitadel/storage";
import type { GatewayRuntimeConfig } from "../config.js";
import { attachOperatorSummary } from "../startup-errors.js";
import { BackupRetentionService } from "./backup-retention-service.js";
import { resolveBackupDirectory } from "./backup-paths.js";

/**
 * Backs up a packaged install's data before a newly installed build first opens its database.
 *
 * Opening storage runs every pending migration, each committed on its own, and an older build
 * refuses a database with versions it doesn't know. Without a copy taken first, a migration that
 * fails partway leaves no way back. The backup uses the ordinary backup format, so the offline
 * restore command can put it back.
 */

export const PRE_UPGRADE_BACKUP_PREFIX = "pre-upgrade-";
/** The startup phase the backup runs in, before storage opens. */
export const PRE_UPGRADE_BACKUP_PHASE = "pre_upgrade_backup";
/** Upgrade backups kept on disk; older ones are removed after a new one is written. */
export const PRE_UPGRADE_BACKUP_KEEP = 3;
const DISABLE_ENV = "GOATCITADEL_PRE_UPGRADE_BACKUP";
const MARKER_FILE = "last-started-build.json";
const MAX_MANIFEST_BYTES = 64 * 1024;

export type PreUpgradeBackupOutcome =
  | { status: "not_packaged" }
  | { status: "same_build"; build: string }
  | { status: "fresh_install"; build: string }
  | { status: "disabled"; build: string }
  | { status: "already_backed_up"; build: string; backupPath: string }
  | { status: "backed_up"; build: string; previousBuild?: string; backupPath: string };

export interface PreUpgradeBackupOptions {
  /** The packaged app folder holding `release-manifest.json`. Defaults to `GOATCITADEL_APP_DIR`. */
  appDir?: string;
  now?: () => Date;
  /** Writes one backup under the given name. Defaults to the backup service with an offline SQLite snapshot. */
  createBackup?: (name: string) => Promise<{ outputPath: string }>;
}

export class PreUpgradeBackupError extends Error {
  public constructor(build: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `GoatCitadel could not back up your data before starting ${build}, so it stopped before changing the database. ` +
        `${reason} Free some disk space and start GoatCitadel again, or set ${DISABLE_ENV}=off to start without a backup.`,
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
  const build = await readPackagedBuild(options.appDir ?? process.env.GOATCITADEL_APP_DIR);
  if (!build) return { status: "not_packaged" };
  const started = await readStartedBuild(config);
  const previousBuild = started?.build;
  if (previousBuild === build) return { status: "same_build", build };
  // A SQLite install with no database yet has nothing to lose. A Postgres database has no file to
  // look for, and dumping a new, empty one is cheap.
  if (config.assistant.database.driver !== "postgres" && !(await exists(config.dbPath))) {
    return { status: "fresh_install", build };
  }
  if (process.env[DISABLE_ENV]?.trim().toLowerCase() === "off") return { status: "disabled", build };

  const backupDir = resolveBackupDirectory();
  const buildPrefix = `${PRE_UPGRADE_BACKUP_PREFIX}${build}-`;
  // A start that failed after its backup must not replace that backup with a half-migrated copy.
  // Only a backup taken since the last clean start counts: an older one for the same build (from
  // before a downgrade and reinstall) predates data a later build wrote.
  const existing = (await listUpgradeBackups(backupDir)).find(
    (entry) => entry.name.startsWith(buildPrefix) && entry.mtimeMs >= (started?.startedAtMs ?? 0),
  );
  if (existing) return { status: "already_backed_up", build, backupPath: existing.path };

  await removeInterruptedUpgradeBackups(backupDir);
  const name = `${buildPrefix}${formatTimestamp((options.now ?? (() => new Date()))())}`;
  let backupPath: string;
  try {
    const createBackup = options.createBackup ?? ((backupName: string) => createOfflineBackup(config, backupName));
    backupPath = (await createBackup(name)).outputPath;
  } catch (error) {
    throw new PreUpgradeBackupError(build, error);
  }
  await pruneUpgradeBackups(backupDir);
  return { status: "backed_up", build, ...(previousBuild ? { previousBuild } : {}), backupPath };
}

/** Records the build that started cleanly, so its next start skips the backup. */
export async function recordStartedBuild(
  config: GatewayRuntimeConfig,
  outcome: PreUpgradeBackupOutcome,
): Promise<void> {
  if (outcome.status === "not_packaged" || outcome.status === "same_build") return;
  const markerPath = startedBuildMarkerPath(config);
  const tempPath = `${markerPath}.tmp-${process.pid}`;
  await fs.mkdir(path.dirname(markerPath), { recursive: true });
  await fs.writeFile(tempPath, `${JSON.stringify({ build: outcome.build, startedAt: new Date().toISOString() })}\n`);
  await fs.rename(tempPath, markerPath);
}

async function createOfflineBackup(config: GatewayRuntimeConfig, name: string): Promise<{ outputPath: string }> {
  // Storage is not open yet, so the SQLite copy is taken straight from the file, read-only.
  const storage = {
    createSqliteSnapshot: (destinationPath: string) => snapshotSqliteDatabaseFile(config.dbPath, destinationPath),
  };
  const service = new BackupRetentionService({ storage: storage as never, config });
  return await service.createBackup({ name });
}

async function readPackagedBuild(appDir: string | undefined): Promise<string | undefined> {
  if (!appDir?.trim()) return undefined;
  let manifest: { version?: unknown; sourceCommit?: unknown; source?: { commit?: unknown } };
  try {
    const manifestPath = path.join(path.resolve(appDir), "release-manifest.json");
    const stat = await fs.stat(manifestPath);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return undefined;
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as typeof manifest;
  } catch {
    return undefined;
  }
  const version = typeof manifest.version === "string" ? manifest.version : "unknown";
  const commit =
    typeof manifest.sourceCommit === "string"
      ? manifest.sourceCommit
      : typeof manifest.source?.commit === "string"
        ? manifest.source.commit
        : "unknown";
  return toNamePart(`${version}-${commit.slice(0, 12)}`);
}

async function readStartedBuild(
  config: GatewayRuntimeConfig,
): Promise<{ build: string; startedAtMs: number } | undefined> {
  try {
    const marker = JSON.parse(await fs.readFile(startedBuildMarkerPath(config), "utf8")) as {
      build?: unknown;
      startedAt?: unknown;
    };
    if (typeof marker.build !== "string") return undefined;
    const startedAtMs = typeof marker.startedAt === "string" ? Date.parse(marker.startedAt) : Number.NaN;
    return { build: marker.build, startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : 0 };
  } catch {
    return undefined;
  }
}

function startedBuildMarkerPath(config: GatewayRuntimeConfig): string {
  return path.join(path.dirname(config.dbPath), MARKER_FILE);
}

async function listUpgradeBackups(backupDir: string): Promise<{ name: string; path: string; mtimeMs: number }[]> {
  let names: string[];
  try {
    names = await fs.readdir(backupDir);
  } catch {
    return [];
  }
  const entries = await Promise.all(
    names
      .filter((name) => name.startsWith(PRE_UPGRADE_BACKUP_PREFIX) && name.endsWith(".backup"))
      .map(async (name) => {
        const entryPath = path.join(backupDir, name);
        const stat = await fs.stat(entryPath).catch(() => undefined);
        return stat?.isDirectory() ? { name, path: entryPath, mtimeMs: stat.mtimeMs } : undefined;
      }),
  );
  return entries.filter((entry) => entry !== undefined);
}

/** A start stopped mid-backup leaves its staging folder behind; the backup service only cleans up in-process. */
async function removeInterruptedUpgradeBackups(backupDir: string): Promise<void> {
  const names = await fs.readdir(backupDir).catch(() => [] as string[]);
  for (const name of names) {
    if (name.startsWith(PRE_UPGRADE_BACKUP_PREFIX) && /\.backup\.tmp-[a-z0-9]+$/u.test(name)) {
      await fs.rm(path.join(backupDir, name), { recursive: true, force: true });
    }
  }
}

async function pruneUpgradeBackups(backupDir: string): Promise<void> {
  const newestFirst = (await listUpgradeBackups(backupDir)).sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const entry of newestFirst.slice(PRE_UPGRADE_BACKUP_KEEP)) {
    await fs.rm(entry.path, { recursive: true, force: true });
  }
}

/** Backup names allow only lowercase letters, digits, dots, dashes and underscores. */
function toNamePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

/** `20261130t120000123z`: milliseconds keep two backups of one build from sharing a name. */
function formatTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, "").toLowerCase();
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
