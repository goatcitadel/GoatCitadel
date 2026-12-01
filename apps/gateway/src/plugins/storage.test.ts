import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewayPlugin } from "./storage.js";
import { shouldStartDeferredInitInBackground, shouldStopBundledPostgresOnClose } from "./storage-runtime.js";

const startup = vi.hoisted(() => ({
  create: vi.fn(),
  stop: vi.fn(),
  backup: vi.fn(async () => ({ status: "not_packaged" })),
  record: vi.fn(async () => undefined),
  order: [] as string[],
}));
vi.mock("../config-files.js", () => ({ repoHasConfigMarker: () => true }));
vi.mock("../config.js", () => ({ loadGatewayConfig: async () => ({}) }));
vi.mock("../bundled-postgres-runtime.js", () => ({
  ensureBundledPostgresRuntime: async () => ({ stop: startup.stop }),
  startInstalledNativePostgresRecovery: () => undefined,
}));
vi.mock("../services/gateway-runtime-factory.js", () => ({ createGatewayRuntime: startup.create }));
vi.mock("../services/pre-upgrade-backup.js", () => ({
  PRE_UPGRADE_BACKUP_PHASE: "pre_upgrade_backup",
  backupBeforeUpgrade: startup.backup,
  recordStartedBuild: startup.record,
}));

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

  it("does not open storage when startup gave up while the upgrade backup was still running", async () => {
    // Fastify stops waiting for a plugin at its timeout and closes the app, but the plugin keeps running.
    const app = Fastify({ pluginTimeout: 50 });
    const lateOutcome = { status: "backed_up", build: "1.0.0-0123456789ab", backupPath: "x" };
    let finishBackup: (outcome: { status: string }) => void = () => undefined;
    startup.stop.mockReset().mockResolvedValue(undefined);
    startup.backup.mockReset().mockImplementation(
      () =>
        new Promise<{ status: string }>((resolve) => {
          finishBackup = resolve;
        }),
    );
    startup.record.mockReset();
    startup.create.mockReset();
    vi.stubEnv("GOATCITADEL_GATEWAY_SUPERVISED", "0");
    try {
      app.register(gatewayPlugin);
      await expect(app.ready()).rejects.toThrow();
      await app.close().catch(() => undefined);

      finishBackup(lateOutcome);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(startup.create).not.toHaveBeenCalled();
      expect(startup.record).not.toHaveBeenCalled();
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
