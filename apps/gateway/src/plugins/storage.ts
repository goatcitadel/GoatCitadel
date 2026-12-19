import fp from "fastify-plugin";
import path from "node:path";
import { takeWindowsDesktopErrandHost } from "../services/desktop-errands/windows-desktop-consent.js";
import { setBootCheckpoint } from "../boot-tracker.js";
import { ensureBundledPostgresRuntime, startInstalledNativePostgresRecovery } from "../bundled-postgres-runtime.js";
import { repoHasConfigMarker } from "../config-files.js";
import { loadGatewayConfig } from "../config.js";
import { getStartupPhaseRecorder } from "../diagnostics/startup-phases.js";
import { claimGatewayRun, type HeldRestoreLock } from "../restore-lock.js";
import { isBundledPostgresLeftRunningError } from "../startup-errors.js";
import {
  createGatewayRuntime,
  type GatewayAuthValidationPort,
  type GatewayRuntimeFactoryOptions,
  type GatewayRuntimePort,
} from "../services/gateway-runtime-factory.js";
import type { GatewayRuntimeConfig } from "../config.js";
import {
  PRE_UPGRADE_BACKUP_PHASE,
  backupBeforeUpgrade,
  recordStartedBuild,
  type PreUpgradeBackupOutcome,
} from "../services/pre-upgrade-backup.js";
import { assertNoUnfinishedRestore } from "../unfinished-restore.js";
import { shouldStartDeferredInitInBackground, shouldStopBundledPostgresOnClose } from "./storage-runtime.js";

declare module "fastify" {
  interface FastifyInstance {
    gatewayRuntime: GatewayRuntimePort;
    gatewayAuth: GatewayAuthValidationPort;
    gatewayConfig: GatewayRuntimeConfig;
  }
}

export type GatewayPluginOptions = Pick<GatewayRuntimeFactoryOptions, "mcpRequesterResolvers">;

export const gatewayPlugin = fp<GatewayPluginOptions>(async (fastify, options) => {
  const desktopErrandHost = takeWindowsDesktopErrandHost();
  const startupPhases = getStartupPhaseRecorder();
  setBootCheckpoint("storage-plugin:detectRootDir");
  const rootDir = detectRootDir();
  // Before anything under the runtime root is read: a restore that is replacing it must finish
  // first, and one started from now on refuses until this Gateway's storage has closed.
  setBootCheckpoint("storage-plugin:restoreLock");
  const restoreLockPhase = startupPhases.open("restore_lock", { owner: "gateway.storage" });
  let closing = false;
  fastify.addHook("onClose", async () => {
    closing = true;
  });
  let runClaim: HeldRestoreLock;
  try {
    runClaim = await claimGatewayRun(rootDir, {
      onRefreshError: (error) => {
        fastify.log.warn(
          error,
          "could not refresh this Gateway's restore lock marker; a restore on another computer or container treats it as stopped five minutes after its last refresh",
        );
      },
    });
  } catch (error) {
    restoreLockPhase.fail(formatStartupPhaseError(error));
    throw error;
  }
  const releaseRunClaim = () =>
    runClaim.release().catch((error: unknown) => {
      fastify.log.warn(
        error,
        "could not remove this Gateway's restore lock marker; restores ignore it once this process exits",
      );
    });
  if (closing) {
    await releaseRunClaim();
    return;
  }
  const shouldStopBundledPostgres = shouldStopBundledPostgresOnClose();
  let bundledPostgres: Awaited<ReturnType<typeof ensureBundledPostgresRuntime>> | undefined;
  let gateway: (GatewayRuntimePort & GatewayAuthValidationPort) | undefined;
  let closePromise: Promise<void> | undefined;
  // Fastify stops waiting for this plugin at its timeout and closes the app, but it cannot stop the
  // plugin. The active step keeps its resources and restore marker until it settles and takes
  // the abandoned- or failed-startup cleanup path.
  let stepRunning = false;
  const runStep = async <T>(work: () => Promise<T>): Promise<T> => {
    stepRunning = true;
    try {
      return await work();
    } finally {
      stepRunning = false;
    }
  };
  // Set when bundled PostgreSQL that a failed start launched could not be stopped and may still be
  // using the data. As after a failed close, the marker then stays until this process exits.
  let postgresLeftRunning = false;
  // Closing and an abandoned startup can both reach this; bundled PostgreSQL is stopped once.
  let postgresStop: Promise<void> | undefined;
  const stopBundledPostgres = async (): Promise<void> => {
    if (!shouldStopBundledPostgres || !bundledPostgres) return;
    await (postgresStop ??= bundledPostgres.stop());
  };
  const closeStorage = () => {
    closing = true;
    if (stepRunning) return Promise.resolve();
    closePromise ??= (async () => {
      try {
        await gateway?.close();
      } finally {
        await stopBundledPostgres();
      }
      // Only now is the database closed, so a restore may begin. After a failed close the marker
      // stays until this process exits, which makes it stale.
      if (!postgresLeftRunning) await releaseRunClaim();
    })();
    return closePromise;
  };
  /** Ends a startup that Fastify gave up on while one of its steps was still running. */
  const abandonStartup = async (step: string): Promise<void> => {
    fastify.log.warn(`startup stopped while ${step}`);
    try {
      await closeStorage();
    } catch (error) {
      // Storage or PostgreSQL may still be open, so, as after a failed close, the marker stays until
      // this process exits.
      fastify.log.error(
        error,
        "could not close storage or stop bundled PostgreSQL after startup stopped; keeping the restore lock",
      );
      return;
    }
  };
  const cleanupFailedStartup = async (error: unknown): Promise<never> => {
    try {
      await closeStorage();
    } catch (cleanupError) {
      fastify.log.error(cleanupError, "Gateway storage startup cleanup failed");
    }
    throw error;
  };
  fastify.addHook("onClose", closeStorage);
  // No live restore holds the lock now, so a record or recovery folder left here is from a restore
  // that did not finish, and the data may be only partly replaced.
  try {
    await runStep(() => assertNoUnfinishedRestore(rootDir));
    restoreLockPhase.close();
  } catch (error) {
    restoreLockPhase.fail(formatStartupPhaseError(error));
    await releaseRunClaim();
    throw error;
  }
  if (closing) return abandonStartup("looking for an unfinished restore, before storage opened");
  setBootCheckpoint("storage-plugin:loadGatewayConfig");
  const loadConfigPhase = startupPhases.open("load_config", { owner: "gateway.storage" });
  let config: GatewayRuntimeConfig;
  try {
    config = await runStep(() => loadGatewayConfig(rootDir));
    loadConfigPhase.close();
  } catch (error) {
    loadConfigPhase.fail(formatStartupPhaseError(error));
    await releaseRunClaim();
    throw error;
  }
  if (closing) return abandonStartup("its settings were loading, before storage opened");
  setBootCheckpoint("storage-plugin:ensureBundledPostgresRuntime");
  const bundledPostgresPhase = startupPhases.open("bundled_postgres", { owner: "gateway.storage" });
  try {
    await runStep(async () => {
      try {
        bundledPostgres = await ensureBundledPostgresRuntime(config);
      } catch (error) {
        // Startup stops what it launched before it fails; when that stop failed too, the error says so.
        // Noted while the step still counts as running, so closing never finds the step ended and its
        // failure not yet read.
        if (isBundledPostgresLeftRunningError(error)) postgresLeftRunning = true;
        throw error;
      }
    });
    bundledPostgresPhase.close(bundledPostgres ? "ready" : "not configured");
  } catch (error) {
    // The diagnostics API publishes phase notes. Keep native and migration errors on the startup failure path.
    bundledPostgresPhase.fail(
      postgresLeftRunning
        ? "Bundled PostgreSQL failed to start and may still be running."
        : "Bundled PostgreSQL did not start.",
    );
    if (!postgresLeftRunning) await releaseRunClaim();
    throw error;
  }
  if (closing) return abandonStartup("bundled PostgreSQL was starting, before storage opened");
  setBootCheckpoint("storage-plugin:postgres-ready");
  // Opening storage runs pending migrations, so a new packaged build backs the data up first.
  setBootCheckpoint("storage-plugin:preUpgradeBackup");
  const preUpgradePhase = startupPhases.open(PRE_UPGRADE_BACKUP_PHASE, { owner: "gateway.storage" });
  let preUpgrade: PreUpgradeBackupOutcome;
  try {
    preUpgrade = await runStep(() => backupBeforeUpgrade(config));
    preUpgradePhase.close(preUpgrade.status);
    if (preUpgrade.status === "backed_up") {
      fastify.log.info({ build: preUpgrade.build, backupPath: preUpgrade.backupPath }, "backed up data before upgrade");
    }
  } catch (error) {
    preUpgradePhase.fail(formatStartupPhaseError(error));
    fastify.log.error(
      error,
      "upgrade backup failed. If startup ran out of time, raise GOATCITADEL_FASTIFY_PLUGIN_TIMEOUT_MS and retry",
    );
    return cleanupFailedStartup(error);
  }
  // A backup that finishes after Fastify gave up must not go on to open storage and run migrations.
  if (closing) return abandonStartup("the upgrade backup was running, before storage opened");
  const createRuntimePhase = startupPhases.open("create_runtime", { owner: "gateway.storage" });
  try {
    gateway = createGatewayRuntime(config, {
      sharedHostLifecycle: fastify.sharedHostLifecycle,
      ...(desktopErrandHost ? { desktopErrandHost } : {}),
      ...(options.mcpRequesterResolvers ? { mcpRequesterResolvers: options.mcpRequesterResolvers } : {}),
    });
    createRuntimePhase.close();
  } catch (error) {
    createRuntimePhase.fail("The Gateway runtime could not be created.");
    return cleanupFailedStartup(error);
  }
  const runtime = gateway;
  setBootCheckpoint("storage-plugin:initCritical-starting");
  const criticalPhase = startupPhases.open("init_critical", { owner: "gateway.storage" });
  try {
    runtime.attachDevDiagnosticsLogger(fastify.log);
    fastify.decorate("gatewayRuntime", runtime);
    fastify.decorate("gatewayAuth", runtime);
    fastify.decorate("gatewayConfig", config);
    await runStep(() => runtime.initCritical());
    criticalPhase.close();
  } catch (error) {
    criticalPhase.fail(formatStartupPhaseError(error));
    return cleanupFailedStartup(error);
  }
  // Recording the build after Fastify gave up could land after a restore, so that build's next start
  // would skip backing up the restored data.
  if (closing) return abandonStartup("storage was opening");
  setBootCheckpoint("storage-plugin:initCritical-returned");
  try {
    await runStep(() => recordStartedBuild(config, preUpgrade));
  } catch (error) {
    // The record dates which upgrade backups are still current; serving writes without it would let a
    // later retry of an upgrade reuse a backup that misses them.
    fastify.log.error(error, "could not record the started build for upgrade backups");
    return cleanupFailedStartup(error);
  }
  if (closing) return abandonStartup("the started build was being recorded");

  const closePostgresRecovery = startInstalledNativePostgresRecovery(
    config,
    () => fastify.sharedHostLifecycle.snapshot().state === "accepting",
  );
  if (closePostgresRecovery) fastify.addHook("preClose", closePostgresRecovery);

  // codeql[js/missing-rate-limiting] Startup initialization is not an HTTP route handler.
  fastify.addHook("onReady", async () => {
    const admission = fastify.sharedHostLifecycle.tryReserve("worker", "gateway:deferred-init");
    if (!admission.admitted) {
      fastify.log.warn(
        { lifecycleState: admission.state },
        "gateway deferred startup skipped because shared-host admission closed",
      );
      return;
    }
    const runDeferredInit = async () => {
      try {
        if (admission.reservation.signal.aborted) return;
        await runtime.startDeferredInit(admission.reservation.signal);
      } finally {
        admission.reservation.release();
      }
    };
    if (shouldStartDeferredInitInBackground()) {
      setImmediate(() => {
        const deferredPhase = startupPhases.open("deferred_init", { owner: "gateway.storage" });
        void runDeferredInit()
          .then(() => deferredPhase.close("background"))
          .catch((error: unknown) => {
            deferredPhase.fail(formatStartupPhaseError(error));
            fastify.log.error(error, "gateway deferred startup failed");
          });
      });
      fastify.log.debug("gateway deferred startup scheduled in background");
      return;
    }
    const deferredPhase = startupPhases.open("deferred_init", { owner: "gateway.storage" });
    try {
      await runDeferredInit();
      deferredPhase.close("blocking");
    } catch (error) {
      deferredPhase.fail(formatStartupPhaseError(error));
      throw error;
    }
  });
});

function detectRootDir(): string {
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

function formatStartupPhaseError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
