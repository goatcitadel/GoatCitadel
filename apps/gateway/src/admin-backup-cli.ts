import path from "node:path";
import { repoHasConfigMarker } from "./config-files.js";
import { probeGatewayAddress } from "./gateway-liveness-probe.js";
import { acquireRestoreLock } from "./restore-lock.js";
import { restoreBackupOffline, verifyBackupOffline } from "./services/backup-retention-service.js";
import { recordDataRestored } from "./services/pre-upgrade-backup.js";

export async function runOfflineBackupCommand(action: string | undefined, args: string[]): Promise<void> {
  const rootDir = resolveRootDir();
  if (action === "restore") {
    const filePath = readFlag(args, "--file");
    const confirm = args.includes("--confirm");
    if (!filePath) {
      throw new Error("Missing required --file <path>");
    }
    if (!confirm) {
      throw new Error("Restore requires --confirm");
    }
    // The lock keeps a Gateway from starting until the restored database is in place, and refuses
    // while a Gateway is using this data. The address check also finds a Gateway that left no
    // marker, such as one from an older build.
    const lock = await acquireRestoreLock(rootDir, {
      onRefreshError: (error) => {
        const reason = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `Could not refresh this restore's lock marker (${reason}). The restore checks the lock again before it changes any data.\n`,
        );
      },
    });
    try {
      await assertGatewayStopped();
      const restored = await restoreBackupOffline({
        rootDir,
        filePath,
        confirm: true,
        beforeRuntimeWrite: async (databasePaths) => {
          // Checking the archive's databases can block long enough to stop the lock's refresh.
          await lock.confirm();
          for (const databasePath of databasePaths) await recordDataRestored(databasePath);
        },
      });
      process.stdout.write(`${JSON.stringify(restored, null, 2)}\n`);
    } finally {
      await lock.release().catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `Could not remove the restore lock ${lock.markerPath} (${reason}). Later restores and GoatCitadel starts ignore it once this command has exited.\n`,
        );
      });
    }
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
