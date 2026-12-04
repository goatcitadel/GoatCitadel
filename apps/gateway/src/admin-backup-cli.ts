import fs from "node:fs/promises";
import path from "node:path";
import { repoHasConfigMarker } from "./config-files.js";
import { probeGatewayAddress } from "./gateway-liveness-probe.js";
import { acquireRestoreLock, type RestoreLock } from "./restore-lock.js";
import { restoreBackupOffline, verifyBackupOffline } from "./services/backup-retention-service.js";
import {
  backupBeforeUpgrade,
  checkRestoreCanBeRecorded,
  listRollbackBackupPairs,
  recordDataRestored,
  verifyRollbackBackupPair,
} from "./services/pre-upgrade-backup.js";
import {
  assertNoUnfinishedRestore,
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
  if (action === "rollback-pairs" || action === "rollback-verify" || action === "rollback-restore") {
    const { loadGatewayConfig } = await import("./config.js");
    const config = await loadGatewayConfig(rootDir, { readOnly: true });
    if (action === "rollback-pairs" && args.length === 0) {
      process.stdout.write(JSON.stringify(await listRollbackBackupPairs(config)) + "\n");
      return;
    }
    if (
      (action === "rollback-verify" ? args.length === 2 : action === "rollback-restore" && args.length === 3) &&
      args[0] &&
      args[1]
    ) {
      const [targetBuild, backupName, expectedManifestSha256] = args;
      if (action === "rollback-verify") {
        await assertNoUnfinishedRestore(rootDir);
        const verified = await verifyRollbackBackupPair(config, targetBuild, backupName);
        process.stdout.write(JSON.stringify({ manifestSha256: verified.manifestSha256 }) + "\n");
        return;
      }
      await withRestoreLock(rootDir, async (lock) => {
        await assertGatewayStopped();
        const verified = await verifyRollbackBackupPair(config, targetBuild, backupName, expectedManifestSha256);
        if (verified.manifestSha256 !== expectedManifestSha256) throw new Error("The reviewed backup changed.");
        const restored = await restoreRecorded(rootDir, verified.filePath, lock, expectedManifestSha256);
        if (!restored.restored || restored.backupId !== backupName)
          throw new Error("Could not confirm the rollback restore.");
        process.stdout.write(JSON.stringify(restored) + "\n");
      });
      return;
    }
    throw new Error("Supply the reviewed target build and backup name.");
  }
  if (action === "prepare-upgrade") {
    const [flag, outgoingAppDir, backupFlag, rollbackBackupName] = args;
    const stagedAppDir = process.env.GOATCITADEL_APP_DIR?.trim();
    if (
      (args.length !== 2 &&
        (args.length !== 4 ||
          backupFlag !== "--rollback-backup-name" ||
          !/^pre-upgrade-rollback-[a-f0-9]{24}$/u.test(rollbackBackupName ?? ""))) ||
      flag !== "--outgoing-app-dir" ||
      !outgoingAppDir ||
      !path.isAbsolute(outgoingAppDir) ||
      !stagedAppDir ||
      !path.isAbsolute(stagedAppDir)
    ) {
      throw new Error("Upgrade backup requires absolute staged and outgoing app paths.");
    }
    await prepareUpgradeBackup(rootDir, stagedAppDir, outgoingAppDir, rollbackBackupName);
    return;
  }
  if (action === "restore" && args.includes("--clear-pending")) {
    // `--file --clear-pending` once named an archive called --clear-pending; it must never clear.
    if (args.includes("--file")) {
      throw new Error("--clear-pending cannot be combined with --file: run one or the other.");
    }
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
    const upgradeConfig = args.includes("--upgrade-profile")
      ? await (await import("./config.js")).loadGatewayConfig(rootDir, { readOnly: true })
      : undefined;
    const verified = await verifyBackupOffline({ filePath, upgradeConfig });
    process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
    return;
  }

  throw new Error("Unknown backup command");
}

async function prepareUpgradeBackup(
  rootDir: string,
  stagedAppDir: string,
  outgoingAppDir: string,
  rollbackBackupName?: string,
): Promise<void> {
  const root = await fs.lstat(rootDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!root) {
    process.stdout.write('{"status":"fresh_install"}\n');
    return;
  }
  if (!root.isDirectory()) throw new Error("The installed runtime root is not a regular directory.");
  await withRestoreLock(rootDir, async (lock) => {
    await assertGatewayStopped("back up the installed data");
    await assertNoUnfinishedRestore(rootDir);
    const { loadGatewayConfig } = await import("./config.js");
    const config = await loadGatewayConfig(rootDir, { readOnly: true });
    const { ensureBundledPostgresRuntime } = await import("./bundled-postgres-runtime.js");
    const bundledPostgres = await ensureBundledPostgresRuntime(config, { existingOnly: true });
    let outcome;
    try {
      await lock.confirm();
      outcome = await backupBeforeUpgrade(config, { appDir: stagedAppDir, outgoingAppDir, rollbackBackupName });
    } finally {
      await bundledPostgres?.stop();
    }
    await assertGatewayStopped("back up the installed data");
    await lock.confirm();
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
  });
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
 * taken before the restore marked as no longer matching the data. A restore that fails before it
 * changed anything removes its record instead. Any other failure leaves the record, even when every
 * database is as it was: settings or transcripts from the archive may already be in place, so the
 * Gateway does not start on data the restore changed only partly. The record keeps how each
 * database looked, so clearing it leaves the upgrade backups of an untouched database reusable.
 */
async function restoreRecorded(rootDir: string, filePath: string, lock: RestoreLock, expectedManifestSha256?: string) {
  let started: StartedRestore | undefined;
  // Once a hook has run, it removed the record or said itself why the Gateway will not start.
  let settled = false;
  try {
    return await restoreBackupOffline({
      rootDir,
      filePath,
      confirm: true,
      ...(expectedManifestSha256 ? { expectedManifestSha256 } : {}),
      beforeRuntimeWrite: async (databasePaths, restoredDigests) => {
        // Checking the archive's databases can block long enough to stop the lock's refresh.
        await lock.confirm();
        for (const databasePath of databasePaths) await checkRestoreCanBeRecorded(databasePath);
        started = await beginRestore(rootDir, { backup: filePath, databasePaths, restoredDigests });
      },
      afterDatabasesPublished: async (publishedPaths) => {
        settled = true;
        if (started) await recordPublishedRestore(started, publishedPaths);
      },
      afterRuntimeUnchanged: async () => {
        settled = true;
        if (started) await revertUnchangedRestore(started);
      },
    });
  } catch (error) {
    if (!started || settled) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    const until = whatLetsItStart(
      started,
      `GoatCitadel will not start until you run the restore again or run ${CLEAR_PENDING_RESTORE_COMMAND} to keep the data as it is now`,
    );
    throw new Error(`${reason} The restore had already begun changing your data, so ${until}.`, { cause: error });
  }
}

/**
 * What lets GoatCitadel start again. `otherwise` is for a restore a clear can settle; a clear never
 * guesses past an earlier record that could not say which databases it replaced.
 */
function whatLetsItStart(pending: PendingRestore, otherwise: string): string {
  if (!pending.followsUnreadable) return otherwise;
  return (
    `GoatCitadel will not start until you check the data, then delete ${pending.recordPath} yourself, running the restore again first if you want it finished: ` +
    "it followed an earlier restore whose record cannot say which databases it replaced"
  );
}

/**
 * Records this restore's databases as restored. Any other database an earlier unfinished restore
 * named is judged as a clear judges it: one it never replaced keeps its upgrade backups, and a
 * complete copy or one that is gone is recorded as restored. One that may be a copy cut off partway
 * keeps the record, as does an earlier record that could not say which databases it named.
 */
async function recordPublishedRestore(started: StartedRestore, publishedPaths: readonly string[]): Promise<void> {
  let uncertain: readonly string[];
  try {
    const earlier = await started.classifyDatabases({ except: publishedPaths });
    uncertain = earlier.uncertain;
    await recordRestored([...publishedPaths, ...earlier.replaced]);
    if (uncertain.length === 0) {
      await (started.followsUnreadable ? started.keepUnknownScope() : started.finish());
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const until = whatLetsItStart(
      started,
      `GoatCitadel will not start until the restore is run again or ${CLEAR_PENDING_RESTORE_COMMAND} clears it`,
    );
    throw new Error(`The backup was restored, but the restore could not be recorded, so ${until}. ${reason}`, {
      cause: error,
    });
  }
  if (uncertain.length > 0) {
    const unknownScope = started.followsUnreadable
      ? " Either way, an earlier restore's record cannot say which databases it replaced, so check all the data before you delete that record."
      : "";
    throw new Error(
      `The backup was restored, but ${uncertain.join(", ")}, which an earlier unfinished restore was replacing, is neither the file that restore found nor the complete copy it was writing, as a restore cut off while copying it leaves it. ` +
        `GoatCitadel will not start until that restore is run again to finish it. If you can no longer run it, check the data, then delete ${started.recordPath} yourself.${unknownScope}`,
    );
  }
  if (started.followsUnreadable) {
    throw new Error(
      "The backup was restored and its databases recorded as restored, but it followed an earlier restore whose record cannot say which databases it replaced, " +
        `so GoatCitadel will not start until you check the data, then delete ${started.recordPath} yourself; that marks no upgrade backup as out of date.`,
    );
  }
}

async function revertUnchangedRestore(started: StartedRestore): Promise<void> {
  try {
    await started.revert();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const until = whatLetsItStart(
      started,
      `GoatCitadel will not start until ${CLEAR_PENDING_RESTORE_COMMAND} clears it`,
    );
    throw new Error(
      `The restore changed nothing, but its unfinished-restore record could not be removed, so ${until}. ${reason}`,
      { cause: error },
    );
  }
}

/** Marks every upgrade backup beside each database as taken before the restore. */
async function recordRestored(databasePaths: readonly string[]): Promise<void> {
  for (const databasePath of databasePaths) await recordDataRestored(databasePath);
}

/**
 * Accepts the data as an unfinished restore left it. A database still as it was keeps its upgrade
 * backups reusable; one that is the complete restored copy, by its SHA-256, is recorded as restored,
 * so the next packaged start backs it up before changing it. Any other database may be a copy cut
 * off partway, so nothing is cleared. A database the restore may have left out of place must be put
 * back first, and a record that cannot be read is not cleared on a guess.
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
  if (pending.unreadable) {
    throw new Error(
      `The unfinished restore was not cleared, because its record ${pending.recordPath} cannot say which databases it replaced. ` +
        "Run the restore again if you still want it, check the data, then delete that record yourself; that marks no upgrade backup as out of date.",
    );
  }
  if (pending.followsUnreadable) {
    throw new Error(
      "The unfinished restore was not cleared, because it followed an earlier restore whose record cannot say which databases it replaced. " +
        `Run the restore again to finish it, check the data, then delete ${pending.recordPath} yourself; that marks no upgrade backup as out of date.`,
    );
  }
  const { unchanged, replaced, uncertain } = await pending.classifyDatabases();
  if (uncertain.length > 0) {
    throw new Error(
      `The unfinished restore was not cleared, because ${uncertain.join(", ")} is neither the file the restore found nor the complete copy it was writing, as a restore cut off while copying it leaves it. ` +
        `Run the restore again to finish it. If you can no longer run it, check the data, then delete ${pending.recordPath} yourself.`,
    );
  }
  try {
    await recordRestored(replaced);
    await pending.finish();
    return { cleared: true, recordedAsRestored: replaced, unchanged };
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
async function assertGatewayStopped(operation = "restore"): Promise<void> {
  const probe = await probeGatewayAddress();
  if (probe.state === "answering") {
    throw new Error(
      `GoatCitadel is still running at ${probe.origin}. Stop it first (goatcitadel stop, or quit the desktop app), then ${operation}.`,
    );
  }
  if (probe.state === "unconfirmed") {
    throw new Error(
      `Could not confirm that GoatCitadel is stopped at ${probe.origin}: ${probe.reason}. ` +
        `Stop it first (goatcitadel stop, or quit the desktop app), check that GATEWAY_HOST and GATEWAY_PORT name its address, then ${operation}.`,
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
