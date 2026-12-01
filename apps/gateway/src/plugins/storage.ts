import fp from "fastify-plugin";
import path from "node:path";
import { setBootCheckpoint } from "../boot-tracker.js";
import { ensureBundledPostgresRuntime, startInstalledNativePostgresRecovery } from "../bundled-postgres-runtime.js";
import { repoHasConfigMarker } from "../config-files.js";
import { loadGatewayConfig } from "../config.js";
import { getStartupPhaseRecorder } from "../diagnostics/startup-phases.js";
import { claimGatewayRun, type HeldRestoreLock } from "../restore-lock.js";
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
  const startupPhases = getStartupPhaseRecorder();
  setBootCheckpoint("storage-plugin:detectRootDir");
  const rootDir = detectRootDir();
  // Before anything under the runtime root is read: a restore that is replacing it must finish
  // first, and one started from now on refuses until this Gateway's storage has closed.
  setBootCheckpoint("storage-plugin:restoreLock");
  const restoreLockPhase = startupPhases.open("restore_lock", { owner: "gateway.storage" });
  let runClaim: HeldRestoreLock;
  try {
    runClaim = await claimGatewayRun(rootDir);
    restoreLockPhase.close();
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
  setBootCheckpoint("storage-plugin:loadGatewayConfig");
  const loadConfigPhase = startupPhases.open("load_config", { owner: "gateway.storage" });
  let config: GatewayRuntimeConfig;
  try {
    config = await loadGatewayConfig(rootDir);
    loadConfigPhase.close();
  } catch (error) {
    loadConfigPhase.fail(formatStartupPhaseError(error));
    await releaseRunClaim();
    throw error;
  }
  setBootCheckpoint("storage-plugin:ensureBundledPostgresRuntime");
  const bundledPostgresPhase = startupPhases.open("bundled_postgres", { owner: "gateway.storage" });
  let bundledPostgres: Awaited<ReturnType<typeof ensureBundledPostgresRuntime>>;
  try {
    bundledPostgres = await ensureBundledPostgresRuntime(config);
    bundledPostgresPhase.close(bundledPostgres ? "ready" : "not configured");
  } catch (error) {
    bundledPostgresPhase.fail(formatStartupPhaseError(error));
    await releaseRunClaim();
    throw error;
  }
  setBootCheckpoint("storage-plugin:postgres-ready");
  const shouldStopBundledPostgres = shouldStopBundledPostgresOnClose();
  let gateway: (GatewayRuntimePort & GatewayAuthValidationPort) | undefined;
  let closePromise: Promise<void> | undefined;
  let closing = false;
  const closeStorage = () => {
    closing = true;
    closePromise ??= (async () => {
      try {
        await gateway?.close();
      } finally {
        if (shouldStopBundledPostgres) {
          await bundledPostgres?.stop();
        }
      }
      // Only now is the database closed, so a restore may begin. After a failed close the marker
      // stays until this process exits, which makes it stale.
      await releaseRunClaim();
    })();
    return closePromise;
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
  // Opening storage runs pending migrations, so a new packaged build backs the data up first.
  setBootCheckpoint("storage-plugin:preUpgradeBackup");
  const preUpgradePhase = startupPhases.open(PRE_UPGRADE_BACKUP_PHASE, { owner: "gateway.storage" });
  let preUpgrade: PreUpgradeBackupOutcome;
  try {
    preUpgrade = await backupBeforeUpgrade(config);
    preUpgradePhase.close(preUpgrade.status);
    if (preUpgrade.status === "backed_up") {
      fastify.log.info({ build: preUpgrade.build, backupPath: preUpgrade.backupPath }, "backed up data before upgrade");
    } else if (preUpgrade.status === "disabled") {
      fastify.log.warn({ build: preUpgrade.build }, "upgrade backup is switched off; starting without one");
    }
  } catch (error) {
    preUpgradePhase.fail(formatStartupPhaseError(error));
    fastify.log.error(
      error,
      "upgrade backup failed. If startup ran out of time, raise GOATCITADEL_FASTIFY_PLUGIN_TIMEOUT_MS; set GOATCITADEL_PRE_UPGRADE_BACKUP=off to start without a backup",
    );
    return cleanupFailedStartup(error);
  }
  // Fastify stops waiting for this plugin at its timeout and closes the app, but it cannot stop the
  // plugin. A backup that finishes after that must not go on to open storage and run migrations.
  if (closing) {
    fastify.log.warn("startup stopped while the upgrade backup was running; storage was not opened");
    return;
  }
  const createRuntimePhase = startupPhases.open("create_runtime", { owner: "gateway.storage" });
  try {
    gateway = createGatewayRuntime(config, {
      sharedHostLifecycle: fastify.sharedHostLifecycle,
      ...(options.mcpRequesterResolvers ? { mcpRequesterResolvers: options.mcpRequesterResolvers } : {}),
    });
    createRuntimePhase.close();
  } catch (error) {
    createRuntimePhase.fail(formatStartupPhaseError(error));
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
    await runtime.initCritical();
    criticalPhase.close();
  } catch (error) {
    criticalPhase.fail(formatStartupPhaseError(error));
    return cleanupFailedStartup(error);
  }
  setBootCheckpoint("storage-plugin:initCritical-returned");
  try {
    await recordStartedBuild(config, preUpgrade);
  } catch (error) {
    // The record dates which upgrade backups are still current; serving writes without it would let a
    // later retry of an upgrade reuse a backup that misses them.
    fastify.log.error(error, "could not record the started build for upgrade backups");
    return cleanupFailedStartup(error);
  }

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
