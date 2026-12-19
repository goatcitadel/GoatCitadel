import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStartupPhaseRecorder } from "../diagnostics/startup-phases.js";
import {
  RESTORE_LOCK_DIRECTORY,
  RestoreInProgressError,
  acquireRestoreLock,
  type HeldRestoreLock,
} from "../restore-lock.js";
import { BundledPostgresLeftRunningError, readOperatorSummary } from "../startup-errors.js";
import { UnfinishedRestoreError, beginRestore } from "../unfinished-restore.js";
import { gatewayPlugin } from "./storage.js";
import { shouldStartDeferredInitInBackground, shouldStopBundledPostgresOnClose } from "./storage-runtime.js";

const startup = vi.hoisted(() => ({
  create: vi.fn(),
  stop: vi.fn(),
  ensurePostgres: vi.fn(),
  backup: vi.fn(async () => ({ status: "not_packaged" })),
  record: vi.fn(async () => undefined),
  order: [] as string[],
  afterClaim: vi.fn<(claim: HeldRestoreLock) => Promise<HeldRestoreLock>>(async (claim) => claim),
}));
vi.mock("../config-files.js", () => ({ repoHasConfigMarker: () => true }));
vi.mock("../config.js", () => ({ loadGatewayConfig: async () => ({}) }));
vi.mock("../restore-lock.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../restore-lock.js")>();
  return {
    ...original,
    claimGatewayRun: async (...args: Parameters<typeof original.claimGatewayRun>) =>
      startup.afterClaim(await original.claimGatewayRun(...args)),
  };
});
vi.mock("../bundled-postgres-runtime.js", () => ({
  ensureBundledPostgresRuntime: () => startup.ensurePostgres(),
  startInstalledNativePostgresRecovery: () => undefined,
}));
vi.mock("../services/gateway-runtime-factory.js", () => ({ createGatewayRuntime: startup.create }));
vi.mock("../services/pre-upgrade-backup.js", () => ({
  PRE_UPGRADE_BACKUP_PHASE: "pre_upgrade_backup",
  backupBeforeUpgrade: startup.backup,
  recordStartedBuild: startup.record,
}));

// The Gateway finds its runtime root through GOATCITADEL_ROOT_DIR, where it leaves its start marker.
let rootDir = "";
beforeEach(async () => {
  startup.afterClaim.mockReset().mockImplementation(async (claim) => claim);
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-storage-plugin-"));
  process.env.GOATCITADEL_ROOT_DIR = rootDir;
  startup.ensurePostgres.mockReset().mockImplementation(async () => ({ stop: startup.stop }));
});
afterEach(async () => {
  delete process.env.GOATCITADEL_ROOT_DIR;
  await fs.rm(rootDir, { recursive: true, force: true });
});

async function listLockMarkers(): Promise<string[]> {
  return (await fs.readdir(path.join(rootDir, RESTORE_LOCK_DIRECTORY)).catch(() => [] as string[])).sort();
}

function openingRuntime() {
  return {
    attachDevDiagnosticsLogger: vi.fn(),
    initCritical: vi.fn(async () => undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function closedAdmission() {
  return {
    tryReserve: () => ({ admitted: false, state: "closed" }),
    snapshot: () => ({ state: "closed" }),
  } as never;
}

/** Long enough that startup always reaches the step under test before Fastify gives up on it. */
const PLUGIN_TIMEOUT_MS = 1_000;

/** A startup step that says when it starts and finishes only when the test says so. */
function heldStep<T>() {
  let markReached: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let resolveStep: (value: T) => void = () => undefined;
  let rejectStep: (error: Error) => void = () => undefined;
  return {
    reached,
    run: () => {
      markReached();
      return new Promise<T>((resolve, reject) => {
        resolveStep = resolve;
        rejectStep = reject;
      });
    },
    finish: (value: T) => resolveStep(value),
    fail: (error: Error) => rejectStep(error),
  };
}

/**
 * Starts the app and checks that startup reached the step under test before Fastify gave up on the
 * plugin, which leaves that step running. Then closes the app, as Fastify's caller does.
 */
async function giveUpDuring(app: FastifyInstance, reached: Promise<void>): Promise<void> {
  const ready = app.ready().then(
    () => "started" as const,
    () => "gave up" as const,
  );
  await expect(Promise.race([reached.then(() => "reached" as const), ready])).resolves.toBe("reached");
  await expect(ready).resolves.toBe("gave up");
  await app.close().catch(() => undefined);
}

describe("Gateway storage startup and offline restore", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses to start while a backup restore holds the lock, before backing up or opening storage", async () => {
    const app = Fastify();
    const restore = await acquireRestoreLock(rootDir);
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset();
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      const refusal = await app.ready().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(RestoreInProgressError);
      expect(readOperatorSummary(refusal)).toBe(
        "A backup restore is replacing your data, so GoatCitadel did not start. Press Retry once the restore finishes. Open Logs for details.",
      );
      expect(startup.backup).not.toHaveBeenCalled();
      expect(startup.create).not.toHaveBeenCalled();
      expect(await listLockMarkers()).toEqual([path.basename(restore.markerPath)]);
    } finally {
      await app.close().catch(() => undefined);
      await restore.release();
    }
  });

  it.each(["an unfinished-restore record", "the SQLite recovery folder"])(
    "refuses to start while a restore that did not finish left %s, and lets a restore in again",
    async (left) => {
      const app = Fastify();
      if (left === "an unfinished-restore record") {
        await beginRestore(rootDir, {
          backup: "nightly.backup",
          databasePaths: [path.join(rootDir, "data", "index.db")],
        });
      } else {
        await fs.mkdir(path.join(rootDir, ".goatcitadel-sqlite-restore", "data"), { recursive: true });
      }
      startup.backup.mockReset();
      startup.create.mockReset();
      startup.ensurePostgres.mockReset();
      vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
      try {
        app.register(gatewayPlugin);
        const refusal = await app.ready().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refusal).toBeInstanceOf(UnfinishedRestoreError);
        expect(readOperatorSummary(refusal)).toBe(
          "A backup restore did not finish, so GoatCitadel did not start. Open Logs to see how to finish the restore or keep the data as it is, then press Retry.",
        );
        expect(startup.ensurePostgres).not.toHaveBeenCalled();
        expect(startup.backup).not.toHaveBeenCalled();
        expect(startup.create).not.toHaveBeenCalled();
        // This start removed its own marker, so the restore that finishes the job can begin.
        const restore = await acquireRestoreLock(rootDir);
        await restore.release();
      } finally {
        await app.close().catch(() => undefined);
      }
    },
  );

  it("keeps a restore out from before it reads its data until its storage has closed", async () => {
    const app = Fastify();
    let markersWhileClosing: string[] = [];
    startup.backup.mockReset().mockResolvedValue({ status: "not_packaged" });
    startup.create.mockReset().mockImplementation(() => ({
      ...openingRuntime(),
      close: vi.fn(async () => {
        markersWhileClosing = await listLockMarkers();
      }),
    }));
    app.decorate("sharedHostLifecycle", closedAdmission());
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await app.ready();
      expect(await listLockMarkers()).toEqual([expect.stringMatching(/^gateway-\d+-[0-9a-f]{8}\.lock$/u)]);
      await expect(acquireRestoreLock(rootDir)).rejects.toThrow("GoatCitadel is running with this data");

      // Fastify stops listening before storage closes, so listening alone must not let a restore in.
      await app.listen({ port: 0, host: "127.0.0.1" });
      await expect(acquireRestoreLock(rootDir)).rejects.toThrow("GoatCitadel is running with this data");
    } finally {
      await app.close();
    }
    expect(markersWhileClosing).toHaveLength(1);
    expect(await listLockMarkers()).toEqual([]);
    const restore = await acquireRestoreLock(rootDir);
    await restore.release();
  });

  it("lets go of its marker when startup fails before storage opens", async () => {
    const app = Fastify();
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockRejectedValue(new Error("backup failed"));
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    app.register(gatewayPlugin);
    await expect(app.ready()).rejects.toThrow("backup failed");
    expect(getStartupPhaseRecorder().snapshot().phases.at(-1)).toMatchObject({
      id: "pre_upgrade_backup",
      status: "failed",
      notes: "The pre-upgrade backup failed.",
    });
    await app.close().catch(() => undefined);
    expect(await listLockMarkers()).toEqual([]);
  });

  it("keeps its marker when storage fails to close, until the process exits", async () => {
    const app = Fastify();
    startup.backup.mockReset().mockResolvedValue({ status: "not_packaged" });
    startup.create.mockReset().mockImplementation(() => ({
      ...openingRuntime(),
      close: vi.fn().mockRejectedValue(new Error("database is locked")),
    }));
    app.decorate("sharedHostLifecycle", closedAdmission());
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    app.register(gatewayPlugin);
    await app.ready();
    await app.close().catch(() => undefined);
    expect(await listLockMarkers()).toHaveLength(1);
  });

  it("lets go of its marker when bundled PostgreSQL fails to start and stopped what it launched", async () => {
    const app = Fastify();
    startup.ensurePostgres.mockReset().mockRejectedValue(new Error("Bundled Postgres did not become reachable"));
    startup.backup.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    app.register(gatewayPlugin);
    await expect(app.ready()).rejects.toThrow("Bundled Postgres did not become reachable");
    expect(getStartupPhaseRecorder().snapshot().phases.at(-1)).toMatchObject({
      id: "bundled_postgres",
      status: "failed",
      notes: "Bundled PostgreSQL did not start.",
    });
    await app.close().catch(() => undefined);
    expect(await listLockMarkers()).toEqual([]);
    expect(startup.backup).not.toHaveBeenCalled();
  });

  it("keeps its marker when bundled PostgreSQL a failed start launched cannot be stopped, until the process exits", async () => {
    const app = Fastify();
    const failure = new BundledPostgresLeftRunningError(
      new Error("Bundled Postgres did not become reachable"),
      new Error("Bundled Postgres docker shutdown failed."),
    );
    startup.ensurePostgres.mockReset().mockRejectedValue(failure);
    startup.backup.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    app.register(gatewayPlugin);
    await expect(app.ready()).rejects.toBe(failure);
    expect(getStartupPhaseRecorder().snapshot().phases.at(-1)).toMatchObject({
      id: "bundled_postgres",
      status: "failed",
      notes: "Bundled PostgreSQL failed to start and may still be running.",
    });
    // Closing the app afterwards must not let a restore in either: PostgreSQL may still be running.
    await app.close().catch(() => undefined);
    expect(await listLockMarkers()).toHaveLength(1);
    expect(startup.backup).not.toHaveBeenCalled();
  });
});

describe("Gateway storage startup upgrade backup", () => {
  afterEach(() => {
    startup.backup.mockReset().mockResolvedValue({ status: "not_packaged" });
    startup.record.mockReset().mockResolvedValue(undefined);
  });

  it("backs up before storage opens and records the build only after a clean start", async () => {
    const app = Fastify();
    const outcome = { status: "backed_up", build: "1.0.0-0123456789ab", backupPath: "x" };
    startup.order.length = 0;
    startup.backup.mockReset().mockImplementation(async () => {
      startup.order.push("backup");
      return outcome;
    });
    startup.record.mockReset().mockImplementation(async () => {
      startup.order.push("record");
    });
    startup.create.mockReset().mockImplementation(() => {
      startup.order.push("open storage");
      return {
        attachDevDiagnosticsLogger: vi.fn(),
        initCritical: vi.fn(async () => {
          startup.order.push("init");
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
    });
    // Deferred startup asks shared-host admission first; closed admission skips it.
    app.decorate("sharedHostLifecycle", {
      tryReserve: () => ({ admitted: false, state: "closed" }),
      snapshot: () => ({ state: "closed" }),
    } as never);
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await app.ready();
      expect(startup.order).toEqual(["backup", "open storage", "init", "record"]);
      expect(startup.record).toHaveBeenCalledWith({}, outcome);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });

  it("stops before opening storage when the upgrade backup fails", async () => {
    const app = Fastify();
    const failure = new Error("backup failed");
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockRejectedValue(failure);
    startup.record.mockReset();
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await expect(app.ready()).rejects.toBe(failure);
      expect(startup.create).not.toHaveBeenCalled();
      expect(startup.record).not.toHaveBeenCalled();
      expect(startup.stop).toHaveBeenCalledTimes(1);
    } finally {
      await app.close().catch(() => undefined);
      vi.unstubAllEnvs();
    }
  });

  it("keeps runtime creation details out of phase notes while preserving the original failure", async () => {
    const app = Fastify();
    const failure = new Error("Internal storage details\n    at openStore (private-location:12:3)");
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockResolvedValue({ status: "not_packaged" });
    startup.create.mockReset().mockImplementation(() => {
      throw failure;
    });
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await expect(app.ready()).rejects.toBe(failure);
      expect(getStartupPhaseRecorder().snapshot().phases.at(-1)).toMatchObject({
        id: "create_runtime",
        status: "failed",
        notes: "The Gateway runtime could not be created.",
      });
      expect(startup.stop).toHaveBeenCalledTimes(1);
      expect(await listLockMarkers()).toEqual([]);
    } finally {
      await app.close().catch(() => undefined);
      vi.unstubAllEnvs();
    }
  });

  it("stops startup when it cannot record that the build started cleanly", async () => {
    // Without the record, a later retry of an upgrade could reuse a backup that misses new writes.
    const app = Fastify();
    const failure = new Error("could not record the started build");
    const close = vi.fn().mockResolvedValue(undefined);
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockResolvedValue({ status: "same_build" });
    startup.record.mockReset().mockRejectedValue(failure);
    startup.create.mockReset().mockImplementation(() => ({
      attachDevDiagnosticsLogger: vi.fn(),
      initCritical: vi.fn(async () => undefined),
      close,
    }));
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await expect(app.ready()).rejects.toBe(failure);
      expect(close).toHaveBeenCalledTimes(1);
      expect(startup.stop).toHaveBeenCalledTimes(1);
    } finally {
      await app.close().catch(() => undefined);
      vi.unstubAllEnvs();
    }
  });

  it("releases a late restore claim without continuing startup after Fastify closes", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const delayed = heldStep<undefined>();
    startup.afterClaim.mockImplementationOnce(async (claim) => {
      await delayed.run();
      return claim;
    });
    startup.ensurePostgres.mockClear();
    app.register(gatewayPlugin);
    try {
      await giveUpDuring(app, delayed.reached);
      expect(await listLockMarkers()).toHaveLength(1);
    } finally {
      delayed.finish(undefined);
      await app.close().catch(() => undefined);
    }
    await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));
    expect(startup.ensurePostgres).not.toHaveBeenCalled();
  });

  it("does not open storage when startup gave up while the upgrade backup was still running", async () => {
    // Fastify stops waiting for a plugin at its timeout and closes the app, but the plugin keeps running.
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const backup = heldStep<{ status: string }>();
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockImplementation(backup.run);
    startup.record.mockReset();
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, backup.reached);
      // The backup still reads the data, so a restore stays out until it stops.
      expect(await listLockMarkers()).toHaveLength(1);

      backup.finish({ status: "backed_up", build: "1.0.0-0123456789ab", backupPath: "x" } as { status: string });
      await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));

      expect(startup.create).not.toHaveBeenCalled();
      expect(startup.record).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps its marker while a late upgrade backup fails, then lets go", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const backup = heldStep<{ status: string }>();
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockImplementation(backup.run);
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, backup.reached);
      expect(await listLockMarkers()).toHaveLength(1);

      backup.fail(new Error("disk full"));
      await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));
      expect(startup.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stops bundled PostgreSQL that finished starting after startup gave up, then lets go", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const postgres = heldStep<{ stop: typeof startup.stop }>();
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.ensurePostgres.mockReset().mockImplementation(postgres.run);
    startup.backup.mockReset();
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, postgres.reached);
      expect(await listLockMarkers()).toHaveLength(1);
      expect(startup.stop).not.toHaveBeenCalled();

      postgres.finish({ stop: startup.stop });
      await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));

      expect(startup.stop).toHaveBeenCalledTimes(1);
      expect(startup.backup).not.toHaveBeenCalled();
      expect(startup.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps its marker when that late PostgreSQL cannot be stopped, until the process exits", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const postgres = heldStep<{ stop: typeof startup.stop }>();
    let stopRefused = false;
    startup.stop.mockReset().mockImplementation(async () => {
      stopRefused = true;
      throw new Error("pg_ctl stop failed");
    });
    startup.ensurePostgres.mockReset().mockImplementation(postgres.run);
    startup.backup.mockReset();
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, postgres.reached);

      postgres.finish({ stop: startup.stop });
      await vi.waitFor(() => expect(stopRefused).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));

      // PostgreSQL may still be running, so a restore stays out.
      expect(await listLockMarkers()).toHaveLength(1);
      expect(startup.stop).toHaveBeenCalledTimes(1);
      expect(startup.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets go once a late bundled PostgreSQL start fails and stopped what it launched", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const postgres = heldStep<{ stop: typeof startup.stop }>();
    startup.ensurePostgres.mockReset().mockImplementation(postgres.run);
    startup.backup.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, postgres.reached);
      expect(await listLockMarkers()).toHaveLength(1);

      postgres.fail(new Error("Bundled Postgres did not become reachable"));
      await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));
      expect(startup.backup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps its marker when a late bundled PostgreSQL start fails and cannot stop what it launched", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const postgres = heldStep<{ stop: typeof startup.stop }>();
    startup.ensurePostgres.mockReset().mockImplementation(postgres.run);
    startup.backup.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, postgres.reached);

      postgres.fail(
        new BundledPostgresLeftRunningError(
          new Error("Bundled Postgres did not become reachable"),
          new Error("Bundled Postgres native shutdown failed."),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));

      // PostgreSQL may still be running, so a restore stays out.
      expect(await listLockMarkers()).toHaveLength(1);
      expect(startup.backup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not record the build when startup gave up while storage was opening, and keeps its marker until then", async () => {
    // Recorded after a restore that came in meanwhile, the build would skip backing up the restored data.
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const init = heldStep<undefined>();
    const close = vi.fn().mockResolvedValue(undefined);
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockResolvedValue({ status: "same_build", build: "1.0.0-0123456789ab" });
    startup.record.mockReset();
    startup.create.mockReset().mockImplementation(() => ({
      attachDevDiagnosticsLogger: vi.fn(),
      initCritical: init.run,
      close,
    }));
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, init.reached);
      expect(close).not.toHaveBeenCalled();
      expect(startup.stop).not.toHaveBeenCalled();
      expect(await listLockMarkers()).toHaveLength(1);

      init.finish(undefined);
      await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));
      expect(close).toHaveBeenCalledTimes(1);
      expect(startup.stop).toHaveBeenCalledTimes(1);
      expect(startup.record).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps its marker while a late started-build record is written, then lets go", async () => {
    const app = Fastify({ pluginTimeout: PLUGIN_TIMEOUT_MS });
    const record = heldStep<undefined>();
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockResolvedValue({ status: "same_build", build: "1.0.0-0123456789ab" });
    startup.record.mockReset().mockImplementation(record.run);
    startup.create.mockReset().mockImplementation(() => openingRuntime());
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await giveUpDuring(app, record.reached);
      expect(await listLockMarkers()).toHaveLength(1);

      record.finish(undefined);
      await vi.waitFor(async () => expect(await listLockMarkers()).toEqual([]));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Gateway storage startup", () => {
  it.each(["construction", "critical initialization"])("cleans up owned resources after failed %s", async (stage) => {
    const app = Fastify();
    const failure = new Error("startup failed");
    const close = vi.fn().mockResolvedValue(undefined);
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.create.mockImplementation(() => {
      if (stage === "construction") throw failure;
      return {
        attachDevDiagnosticsLogger: vi.fn(),
        initCritical: vi.fn().mockRejectedValue(failure),
        close,
      };
    });
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await expect(app.ready()).rejects.toBe(failure);
      expect(close).toHaveBeenCalledTimes(stage === "construction" ? 0 : 1);
      expect(startup.stop).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await app.close();
      } finally {
        vi.unstubAllEnvs();
      }
    }
    expect(startup.stop).toHaveBeenCalledTimes(1);
  });
});

describe("shouldStopBundledPostgresOnClose", () => {
  it("keeps bundled Postgres running for supervised dev restarts", () => {
    expect(shouldStopBundledPostgresOnClose("1")).toBe(false);
  });

  it("stops bundled Postgres when the gateway is not supervisor-managed", () => {
    expect(shouldStopBundledPostgresOnClose(undefined)).toBe(true);
    expect(shouldStopBundledPostgresOnClose("0")).toBe(true);
  });
});

describe("shouldStartDeferredInitInBackground", () => {
  it("only backgrounds deferred startup for supervised dev restarts", () => {
    expect(shouldStartDeferredInitInBackground("1")).toBe(true);
    expect(shouldStartDeferredInitInBackground(undefined)).toBe(false);
    expect(shouldStartDeferredInitInBackground("0")).toBe(false);
  });
});
