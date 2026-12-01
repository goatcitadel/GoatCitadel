import path from "node:path";
import { repoHasConfigMarker } from "./config-files.js";
import { probeGatewayAddress } from "./gateway-liveness-probe.js";
import { acquireRestoreLock, type RestoreLock } from "./restore-lock.js";
import { restoreBackupOffline, verifyBackupOffline } from "./services/backup-retention-service.js";
import { checkRestoreCanBeRecorded, recordDataRestored } from "./services/pre-upgrade-backup.js";
import {
  beginRestore,
  CLEAR_PENDING_RESTORE_COMMAND,
  describeSqliteRestoreRecovery,
  findPendingRestore,
  findSqliteRestoreRecovery,
  type PendingRestore,
  type StartedRestore,
} from "./unfinished-restore.js";

export async function runOfflineBackupCommand(action: string | undefined, args: string[]): Promise<void> {
  const rootDir = resolveRootDir();
  if (action === "restore" && args.includes("--clear-pending")) {
    if (!args.includes("--confirm")) {
      throw new Error("Clearing an unfinished restore requires --confirm");
    }
    await withRestoreLock(rootDir, async (lock) => {
      await assertGatewayStopped();
      await lock.confirm();
      const cleared = await clearPendingRestore(rootDir);
      process.stdout.write(`${JSON.stringify(cleared, null, 2)}\n`);
    });
    return;
  }
  if (action === "restore") {
    const filePath = readFlag(args, "--file");
    const confirm = args.includes("--confirm");
    if (!filePath) {
      throw new Error("Missing required --file <path>");
    }
    if (!confirm) {
      throw new Error("Restore requires --confirm");
    }
    await withRestoreLock(rootDir, async (lock) => {
      await assertGatewayStopped();
      const restored = await restoreRecorded(rootDir, filePath, lock);
      process.stdout.write(`${JSON.stringify(restored, null, 2)}\n`);
    });
    return;
  }

  if (action === "verify") {
    const filePath = readFlag(args, "--file");
    if (!filePath) {
      throw new Error("Missing required --file <path>");
    }
    const verified = await verifyBackupOffline({
      filePath,
    });
    process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
    return;
  }

  throw new Error("Unknown backup command");
}

/**
 * The lock keeps a Gateway from starting while `work` runs, and refuses while a Gateway is using
 * this data. The address check also finds a Gateway that left no marker, such as one from an older
 * build.
 */
async function withRestoreLock(rootDir: string, work: (lock: RestoreLock) => Promise<void>): Promise<void> {
  const lock = await acquireRestoreLock(rootDir, {
    onRefreshError: (error) => {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Could not refresh this restore's lock marker (${reason}). The restore checks the lock again before it changes any data.\n`,
      );
    },
  });
  try {
    await work(lock);
  } finally {
    await lock.release().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Could not remove the restore lock ${lock.markerPath} (${reason}). Later restores and GoatCitadel starts ignore it once this command has exited.\n`,
      );
    });
  }
}

/**
 * Restores in two steps of bookkeeping. Before anything changes, an unfinished-restore record keeps
 * the Gateway from starting. Only once the restored databases are in place are the upgrade backups
 * taken before the restore marked as no longer matching the data; a restore that fails with every
 * database as it was removes its record instead, so the backup of the data it kept is still reused.
 * A restore cut off, or one whose rollback failed, leaves the record, so the Gateway does not start
 * on data it may have changed only partly.
 */
async function restoreRecorded(rootDir: string, filePath: string, lock: RestoreLock) {
  let started: StartedRestore | undefined;
  return await restoreBackupOffline({
    rootDir,
    filePath,
    confirm: true,
    beforeRuntimeWrite: async (databasePaths) => {
      // Checking the archive's databases can block long enough to stop the lock's refresh.
      await lock.confirm();
      for (const databasePath of databasePaths) await checkRestoreCanBeRecorded(databasePath);
      started = await beginRestore(rootDir, { backup: filePath, databasePaths });
    },
    afterDatabasesPublished: async () => {
      if (!started) return;
      try {
        await recordRestoreFinished(started, started.databasePaths);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `The backup was restored, but the restore could not be recorded, so GoatCitadel will not start until the restore is run again or ${CLEAR_PENDING_RESTORE_COMMAND} clears it. ${reason}`,
          { cause: error },
        );
      }
    },
    afterDatabasesKept: async () => {
      try {
        await started?.revert();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Every database is as it was, but the restore's unfinished-restore record could not be removed, so GoatCitadel will not start until ${CLEAR_PENDING_RESTORE_COMMAND} clears it. ${reason}`,
          { cause: error },
        );
      }
    },
  });
}

/** Marks every upgrade backup beside each database as taken before the restore, then removes the record. */
async function recordRestoreFinished(pending: PendingRestore, databasePaths: readonly string[]): Promise<void> {
  for (const databasePath of databasePaths) await recordDataRestored(databasePath);
  await pending.finish();
}

/**
 * Accepts the data as an unfinished restore left it. A database that changed since the restore
 * began, or whose earlier state is not known, is recorded as restored, so the next packaged start
 * backs it up before changing it; one still as it was keeps its upgrade backups reusable. A database
 * the restore may have left out of place must be put back first.
 */
async function clearPendingRestore(
  rootDir: string,
): Promise<{ cleared: boolean; recordedAsRestored?: readonly string[]; unchanged?: readonly string[] }> {
  const recovery = await findSqliteRestoreRecovery(rootDir);
  if (recovery) {
    throw new Error(
      "The unfinished restore was not cleared, because its SQLite recovery folder is still there. " +
        `${describeSqliteRestoreRecovery(rootDir, recovery)} Then run this again.`,
    );
  }
  const pending = await findPendingRestore(rootDir);
  if (!pending) return { cleared: false };
  try {
    const replaced = await pending.findReplacedDatabases();
    await recordRestoreFinished(pending, replaced);
    return {
      cleared: true,
      recordedAsRestored: replaced,
      unchanged: pending.databasePaths.filter((databasePath) => !replaced.includes(databasePath)),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not clear the unfinished restore, so GoatCitadel still will not start. ${reason}`, {
      cause: error,
    });
  }
}

/**
 * A running Gateway holds the database open: on Windows the swap fails after other files were
 * already copied, and elsewhere it keeps writing to the replaced file.
 */
async function assertGatewayStopped(): Promise<void> {
  const probe = await probeGatewayAddress();
  if (probe.state === "answering") {
    throw new Error(
      `GoatCitadel is still running at ${probe.origin}. Stop it first (goatcitadel stop, or quit the desktop app), then restore.`,
    );
  }
  if (probe.state === "unconfirmed") {
    throw new Error(
      `Could not confirm that GoatCitadel is stopped at ${probe.origin}: ${probe.reason}. ` +
        "Stop it first (goatcitadel stop, or quit the desktop app), check that GATEWAY_HOST and GATEWAY_PORT name its address, then restore.",
    );
  }
}

function readFlag(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  if (index < 0) {
    return null;
  }
  return args[index + 1] ?? null;
}

function resolveRootDir(): string {
  const envRoot = process.env.GOATCITADEL_ROOT_DIR?.trim();
  if (envRoot) {
    return path.resolve(envRoot);
  }

  const candidates = [process.cwd(), path.resolve(process.cwd(), ".."), path.resolve(process.cwd(), "../..")];

  for (const candidate of candidates) {
    if (repoHasConfigMarker(candidate)) {
      return candidate;
    }
  }

  return path.resolve(process.cwd(), "../..");
}
