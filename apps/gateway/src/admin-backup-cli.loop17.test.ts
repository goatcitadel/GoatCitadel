import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  repoHasConfigMarker: vi.fn(),
  restoreBackupOffline: vi.fn(),
  verifyBackupOffline: vi.fn(),
  probeGatewayAddress: vi.fn(),
  acquireRestoreLock: vi.fn(),
  releaseRestoreLock: vi.fn(),
  confirmRestoreLock: vi.fn(),
  recordDataRestored: vi.fn(),
  checkRestoreCanBeRecorded: vi.fn(),
  beginRestore: vi.fn(),
  revertRestore: vi.fn(),
  finishRestore: vi.fn(),
  findPendingRestore: vi.fn(),
  findSqliteRestoreRecovery: vi.fn(),
  classifyDatabases: vi.fn(),
  keepUnknownScope: vi.fn(),
  order: [] as string[],
}));

vi.mock("./restore-lock.js", () => ({
  acquireRestoreLock: mocks.acquireRestoreLock,
}));

vi.mock("./services/pre-upgrade-backup.js", () => ({
  checkRestoreCanBeRecorded: mocks.checkRestoreCanBeRecorded,
  recordDataRestored: mocks.recordDataRestored,
}));

vi.mock("./unfinished-restore.js", () => ({
  CLEAR_PENDING_RESTORE_COMMAND: "goatcitadel admin backup restore --clear-pending --confirm",
  beginRestore: mocks.beginRestore,
  describeSqliteRestoreRecovery: (_rootDir: string, recovery: { path: string }) => `It left ${recovery.path}.`,
  findPendingRestore: mocks.findPendingRestore,
  findSqliteRestoreRecovery: mocks.findSqliteRestoreRecovery,
}));

type RestoreHooks = {
  beforeRuntimeWrite?: (databasePaths: readonly string[]) => Promise<void>;
  afterDatabasesPublished?: (databasePaths: readonly string[]) => Promise<void>;
  afterRuntimeUnchanged?: (databasePaths: readonly string[]) => Promise<void>;
};

vi.mock("./config-files.js", () => ({
  repoHasConfigMarker: mocks.repoHasConfigMarker,
}));

vi.mock("./gateway-liveness-probe.js", () => ({
  probeGatewayAddress: mocks.probeGatewayAddress,
}));

vi.mock("./services/backup-retention-service.js", () => ({
  restoreBackupOffline: mocks.restoreBackupOffline,
  verifyBackupOffline: mocks.verifyBackupOffline,
}));

const { runOfflineBackupCommand } = await import("./admin-backup-cli.js");

const RECORD_PATH = "C:/goat/root/.goatcitadel-restore-lock/unfinished-restore.json";

/** The record `beginRestore` hands back, naming `databasePaths`. */
function startedRestore(databasePaths: readonly string[], extra: Record<string, unknown> = {}) {
  return {
    recordPath: RECORD_PATH,
    unreadable: false,
    followsUnreadable: false,
    databasePaths,
    classifyDatabases: mocks.classifyDatabases,
    keepUnknownScope: mocks.keepUnknownScope,
    revert: mocks.revertRestore,
    finish: mocks.finishRestore,
    ...extra,
  };
}

const originalRootDir = process.env.GOATCITADEL_ROOT_DIR;

describe("admin backup CLI", () => {
  let output: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    output = [];
    mocks.repoHasConfigMarker.mockReset();
    mocks.restoreBackupOffline.mockReset();
    mocks.verifyBackupOffline.mockReset();
    mocks.probeGatewayAddress.mockReset().mockResolvedValue({ state: "stopped" });
    mocks.order.length = 0;
    mocks.releaseRestoreLock.mockReset().mockImplementation(async () => {
      mocks.order.push("release lock");
    });
    mocks.confirmRestoreLock.mockReset().mockImplementation(async () => {
      mocks.order.push("confirm lock");
    });
    mocks.recordDataRestored.mockReset().mockImplementation(async (databasePath: string) => {
      mocks.order.push(`record restore beside ${databasePath}`);
    });
    mocks.checkRestoreCanBeRecorded.mockReset().mockImplementation(async (databasePath: string) => {
      mocks.order.push(`check records beside ${databasePath}`);
    });
    mocks.revertRestore.mockReset().mockImplementation(async () => {
      mocks.order.push("remove unfinished-restore record");
    });
    mocks.finishRestore.mockReset().mockImplementation(async () => {
      mocks.order.push("finish unfinished-restore record");
    });
    mocks.classifyDatabases.mockReset().mockResolvedValue({ unchanged: [], replaced: [], uncertain: [] });
    mocks.keepUnknownScope.mockReset().mockImplementation(async () => {
      mocks.order.push("leave a record naming no database");
    });
    mocks.beginRestore
      .mockReset()
      .mockImplementation(async (_rootDir: string, restore: { databasePaths: readonly string[] }) => {
        mocks.order.push("write unfinished-restore record");
        return startedRestore(restore.databasePaths);
      });
    mocks.findPendingRestore.mockReset().mockResolvedValue(undefined);
    mocks.findSqliteRestoreRecovery.mockReset().mockResolvedValue(undefined);
    mocks.acquireRestoreLock.mockReset().mockImplementation(async () => {
      mocks.order.push("acquire lock");
      return { markerPath: "restore.lock", release: mocks.releaseRestoreLock, confirm: mocks.confirmRestoreLock };
    });
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(path.join("C:", "repo", "apps", "gateway"));
    delete process.env.GOATCITADEL_ROOT_DIR;
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    cwdSpy.mockRestore();
    if (originalRootDir === undefined) {
      delete process.env.GOATCITADEL_ROOT_DIR;
    } else {
      process.env.GOATCITADEL_ROOT_DIR = originalRootDir;
    }
  });

  it("refuses to restore while a Gateway answers on its address", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.probeGatewayAddress.mockResolvedValue({ state: "answering", origin: "http://127.0.0.1:8787" });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
      "GoatCitadel is still running at http://127.0.0.1:8787. Stop it first (goatcitadel stop, or quit the desktop app), then restore.",
    );
    expect(mocks.restoreBackupOffline).not.toHaveBeenCalled();
  });

  it("refuses to restore when it cannot confirm the Gateway has stopped", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.probeGatewayAddress.mockResolvedValue({
      state: "unconfirmed",
      origin: "http://gateway.lan:8787",
      reason: "the check failed (ENOTFOUND)",
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
      "Could not confirm that GoatCitadel is stopped at http://gateway.lan:8787: the check failed (ENOTFOUND). " +
        "Stop it first (goatcitadel stop, or quit the desktop app), check that GATEWAY_HOST and GATEWAY_PORT name its address, then restore.",
    );
    expect(mocks.restoreBackupOffline).not.toHaveBeenCalled();
  });

  it("holds the restore lock from before the address check until the restore has finished", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.probeGatewayAddress.mockImplementation(async () => {
      mocks.order.push("check address");
      return { state: "stopped" };
    });
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      mocks.order.push("check archive");
      await input.beforeRuntimeWrite?.(["data/index.db", "data/other.db"]);
      mocks.order.push("write data");
      await input.afterDatabasesPublished?.(["data/index.db", "data/other.db"]);
      return { restored: true };
    });

    await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);

    expect(mocks.acquireRestoreLock).toHaveBeenCalledWith(path.resolve("C:/goat/root"), {
      onRefreshError: expect.any(Function),
    });
    expect(mocks.beginRestore).toHaveBeenCalledWith(path.resolve("C:/goat/root"), {
      backup: "backup.zip",
      databasePaths: ["data/index.db", "data/other.db"],
    });
    // Checking the archive can block long enough to stop the lock's refresh, so the lock is checked
    // again before anything is written. The upgrade backups stop matching the data only once the
    // restored databases are in place; until then the unfinished-restore record keeps the Gateway
    // from starting.
    expect(mocks.order).toEqual([
      "acquire lock",
      "check address",
      "check archive",
      "confirm lock",
      "check records beside data/index.db",
      "check records beside data/other.db",
      "write unfinished-restore record",
      "write data",
      "record restore beside data/index.db",
      "record restore beside data/other.db",
      "finish unfinished-restore record",
      "release lock",
    ]);
  });

  it("writes nothing when the lock was lost while the archive was checked", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const lost = new Error("This restore's lock marker restore.lock was removed while the restore was getting ready");
    mocks.confirmRestoreLock.mockRejectedValue(lost);
    const written = vi.fn();
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      written();
      return { restored: true };
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toBe(lost);
    expect(mocks.checkRestoreCanBeRecorded).not.toHaveBeenCalled();
    expect(mocks.beginRestore).not.toHaveBeenCalled();
    expect(mocks.recordDataRestored).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the upgrade backup record beside a database cannot be read", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const unreadable = new Error(
      "Could not read the restore's records in data, so the restore stopped before changing any data.",
    );
    mocks.checkRestoreCanBeRecorded.mockRejectedValue(unreadable);
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      return { restored: true };
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toBe(unreadable);
    expect(mocks.beginRestore).not.toHaveBeenCalled();
  });

  it("removes its unfinished-restore record and keeps the upgrade backups reusable when it fails before changing anything", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const failure = new Error("EACCES: permission denied, mkdir 'C:/goat/root/data/transcripts'");
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      await input.afterRuntimeUnchanged?.(["data/index.db"]);
      throw failure;
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toBe(failure);
    expect(mocks.order).toEqual([
      "acquire lock",
      "confirm lock",
      "check records beside data/index.db",
      "write unfinished-restore record",
      "remove unfinished-restore record",
      "release lock",
    ]);
    expect(mocks.recordDataRestored).not.toHaveBeenCalled();
    expect(mocks.finishRestore).not.toHaveBeenCalled();
  });

  it("explains an unfinished-restore record that could not be removed after a restore that changed nothing", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.revertRestore.mockRejectedValue(new Error("EPERM: operation not permitted"));
    let keptError: unknown;
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      keptError = await input.afterRuntimeUnchanged?.(["data/index.db"]).catch((error: unknown) => error);
      throw keptError;
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
      "The restore changed nothing, but its unfinished-restore record could not be removed, so GoatCitadel will not start until goatcitadel admin backup restore --clear-pending --confirm clears it. EPERM: operation not permitted",
    );
  });

  it("keeps its unfinished-restore record, and says how to finish, when it fails after copying settings or transcripts", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    // Every database is as it was, but files from the archive are already in place.
    const failure = new Error("ENOSPC: no space left on device, copyfile 'data/transcripts/session.jsonl'");
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      throw failure;
    });

    const refusal = await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]).catch(
      (error: unknown) => error as Error,
    );

    expect(refusal?.message).toBe(
      "ENOSPC: no space left on device, copyfile 'data/transcripts/session.jsonl' The restore had already begun changing your data, so GoatCitadel will not start until you run the restore again or run goatcitadel admin backup restore --clear-pending --confirm to keep the data as it is now.",
    );
    expect(refusal?.cause).toBe(failure);
    expect(mocks.revertRestore).not.toHaveBeenCalled();
    expect(mocks.finishRestore).not.toHaveBeenCalled();
    expect(mocks.recordDataRestored).not.toHaveBeenCalled();
    expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
  });

  it("leaves its unfinished-restore record when it stops with a database it could not put back", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const failure = new Error(
      "SQLite restore rollback needs operator recovery: C:/goat/root/.goatcitadel-sqlite-restore",
    );
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      throw failure;
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
      "SQLite restore rollback needs operator recovery: C:/goat/root/.goatcitadel-sqlite-restore The restore had already begun changing your data",
    );
    // As a restore cut off partway does, so the Gateway refuses to start on that data.
    expect(mocks.revertRestore).not.toHaveBeenCalled();
    expect(mocks.finishRestore).not.toHaveBeenCalled();
    expect(mocks.recordDataRestored).not.toHaveBeenCalled();
    expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
  });

  it("says the backup was restored when the restore cannot be recorded, and keeps the record", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.recordDataRestored.mockRejectedValue(new Error("Could not record the restore in data. ENOSPC"));
    mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
      await input.beforeRuntimeWrite?.(["data/index.db"]);
      await input.afterDatabasesPublished?.(["data/index.db"]);
      return { restored: true };
    });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
      "The backup was restored, but the restore could not be recorded, so GoatCitadel will not start until the restore is run again or goatcitadel admin backup restore --clear-pending --confirm clears it. Could not record the restore in data. ENOSPC",
    );
    expect(mocks.finishRestore).not.toHaveBeenCalled();
  });

  describe("a rerun after an earlier unfinished restore", () => {
    beforeEach(() => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      // An earlier attempt named data/a.db; this rerun publishes only data/b.db.
      mocks.beginRestore.mockImplementation(async () => {
        mocks.order.push("write unfinished-restore record");
        return startedRestore(["data/a.db", "data/b.db"]);
      });
      mocks.restoreBackupOffline.mockImplementation(async (input: RestoreHooks) => {
        await input.beforeRuntimeWrite?.(["data/b.db"]);
        await input.afterDatabasesPublished?.(["data/b.db"]);
        return { restored: true };
      });
    });

    it("records the databases it published, and any other the earlier restore replaced that a clear would accept", async () => {
      mocks.classifyDatabases.mockResolvedValue({ unchanged: ["data/a.db"], replaced: [], uncertain: [] });

      await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);

      // Its own databases are complete copies, so only the rest are judged.
      expect(mocks.classifyDatabases).toHaveBeenCalledWith({ except: ["data/b.db"] });
      expect(mocks.recordDataRestored.mock.calls.map(([databasePath]) => databasePath)).toEqual(["data/b.db"]);
      expect(mocks.finishRestore).toHaveBeenCalledTimes(1);

      // Had the earlier attempt put a complete copy of data/a.db in place, it is recorded too.
      mocks.recordDataRestored.mockClear();
      mocks.classifyDatabases.mockResolvedValue({ unchanged: [], replaced: ["data/a.db"], uncertain: [] });
      await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);
      expect(mocks.recordDataRestored.mock.calls.map(([databasePath]) => databasePath).sort()).toEqual([
        "data/a.db",
        "data/b.db",
      ]);
    });

    it("keeps the record while the earlier restore left a database that may be a copy cut off partway", async () => {
      mocks.classifyDatabases.mockResolvedValue({ unchanged: [], replaced: [], uncertain: ["data/a.db"] });

      await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
        "The backup was restored, but data/a.db, which an earlier unfinished restore was replacing, is neither the file that restore found nor the complete copy it was writing, as a restore cut off while copying it leaves it. " +
          `GoatCitadel will not start until that restore is run again to finish it. If you can no longer run it, check the data, then delete ${RECORD_PATH} yourself.`,
      );
      // What it published itself is recorded, so no upgrade backup from before it is reused.
      expect(mocks.recordDataRestored.mock.calls.map(([databasePath]) => databasePath)).toEqual(["data/b.db"]);
      expect(mocks.finishRestore).not.toHaveBeenCalled();
      expect(mocks.keepUnknownScope).not.toHaveBeenCalled();
    });

    it("leaves a record naming no database when an earlier record could not say which databases it replaced", async () => {
      mocks.beginRestore.mockImplementation(async () => {
        mocks.order.push("write unfinished-restore record");
        return startedRestore(["data/b.db"], { followsUnreadable: true });
      });

      await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
        "The backup was restored and its databases recorded as restored, but it followed an earlier restore whose record cannot say which databases it replaced, " +
          `so GoatCitadel will not start until you check the data, then delete ${RECORD_PATH} yourself; that marks no upgrade backup as out of date.`,
      );
      expect(mocks.order.slice(-3)).toEqual([
        "record restore beside data/b.db",
        "leave a record naming no database",
        "release lock",
      ]);
      expect(mocks.finishRestore).not.toHaveBeenCalled();
    });

    it("never points at --clear-pending, which refuses, after a record that could not say which databases it replaced", async () => {
      mocks.beginRestore.mockImplementation(async () => {
        mocks.order.push("write unfinished-restore record");
        return startedRestore(["data/b.db"], { followsUnreadable: true });
      });
      const until =
        `GoatCitadel will not start until you check the data, then delete ${RECORD_PATH} yourself, running the restore again first if you want it finished: ` +
        "it followed an earlier restore whose record cannot say which databases it replaced.";
      const failures = {
        "recording the restore fails": () => {
          mocks.recordDataRestored.mockRejectedValueOnce(new Error("ENOSPC"));
        },
        "a copy fails after the restore began changing data": () => {
          mocks.restoreBackupOffline.mockImplementationOnce(async (input: RestoreHooks) => {
            await input.beforeRuntimeWrite?.(["data/b.db"]);
            throw new Error("ENOSPC: copyfile");
          });
        },
        "a restore that changed nothing cannot take its record back": () => {
          mocks.revertRestore.mockRejectedValueOnce(new Error("EPERM"));
          mocks.restoreBackupOffline.mockImplementationOnce(async (input: RestoreHooks) => {
            await input.beforeRuntimeWrite?.(["data/b.db"]);
            await input.afterRuntimeUnchanged?.(["data/b.db"]);
            throw new Error("EIO: read");
          });
        },
      };

      for (const [failure, arrange] of Object.entries(failures)) {
        arrange();
        const refusal = await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]).catch(
          (error: unknown) => error as Error,
        );
        expect(refusal?.message, failure).toContain(until);
        expect(refusal?.message, failure).not.toContain("--clear-pending");
      }
    });
  });

  it("releases the restore lock when the restore fails", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const failure = new Error("restore failed");
    mocks.restoreBackupOffline.mockRejectedValue(failure);

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toBe(failure);
    expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
  });

  it("releases the restore lock when the Gateway is still running", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.probeGatewayAddress.mockResolvedValue({ state: "answering", origin: "http://127.0.0.1:8787" });

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toThrow(
      "GoatCitadel is still running",
    );
    expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
  });

  it("neither checks the address nor restores while another restore or a starting Gateway holds the lock", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const refusal = new Error("Another backup restore is already running for this data");
    mocks.acquireRestoreLock.mockRejectedValue(refusal);

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toBe(refusal);
    expect(mocks.probeGatewayAddress).not.toHaveBeenCalled();
    expect(mocks.restoreBackupOffline).not.toHaveBeenCalled();
  });

  it("says so on stderr when the restore lock's marker cannot be refreshed", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.restoreBackupOffline.mockResolvedValue({ restored: true });
    await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);
    const { onRefreshError } = mocks.acquireRestoreLock.mock.calls[0]![1] as {
      onRefreshError: (error: unknown) => void;
    };
    const stderr: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      onRefreshError(new Error("EPERM: operation not permitted, utime 'restore.lock'"));
    } finally {
      stderrSpy.mockRestore();
    }

    expect(stderr.join("")).toBe(
      "Could not refresh this restore's lock marker (EPERM: operation not permitted, utime 'restore.lock'). The restore checks the lock again before it changes any data.\n",
    );
  });

  it("reports a restore that finished even when its lock could not be removed", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    mocks.restoreBackupOffline.mockResolvedValue({ restored: true });
    mocks.releaseRestoreLock.mockRejectedValue(new Error("EPERM: operation not permitted"));
    const stderr: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);
    } finally {
      stderrSpy.mockRestore();
    }

    expect(JSON.parse(output.join(""))).toEqual({ restored: true });
    expect(stderr.join("")).toBe(
      "Could not remove the restore lock restore.lock (EPERM: operation not permitted). Later restores and GoatCitadel starts ignore it once this command has exited.\n",
    );
  });

  it("restores a backup only when a file and confirmation are provided", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "  C:/goat/root  ";
    mocks.restoreBackupOffline.mockResolvedValue({ restored: true, filePath: "backup.zip" });

    await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);

    expect(mocks.restoreBackupOffline).toHaveBeenCalledWith({
      rootDir: path.resolve("C:/goat/root"),
      filePath: "backup.zip",
      confirm: true,
      beforeRuntimeWrite: expect.any(Function),
      afterDatabasesPublished: expect.any(Function),
      afterRuntimeUnchanged: expect.any(Function),
    });
    expect(JSON.parse(output.join(""))).toEqual({ restored: true, filePath: "backup.zip" });

    await expect(runOfflineBackupCommand("restore", ["--confirm"])).rejects.toThrow("Missing required --file <path>");
    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip"])).rejects.toThrow(
      "Restore requires --confirm",
    );
  });

  describe("--clear-pending", () => {
    const pendingPaths = [path.join("C:", "goat", "root", "data", "index.db")];

    it("needs confirmation", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";

      await expect(runOfflineBackupCommand("restore", ["--clear-pending"])).rejects.toThrow(
        "Clearing an unfinished restore requires --confirm",
      );
      expect(mocks.acquireRestoreLock).not.toHaveBeenCalled();
    });

    it("never clears when it is given as the value of --file, or alongside one", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";

      for (const args of [
        ["--file", "--clear-pending", "--confirm"],
        ["--clear-pending", "--file", "backup.zip", "--confirm"],
      ]) {
        await expect(runOfflineBackupCommand("restore", args)).rejects.toThrow(
          "--clear-pending cannot be combined with --file: run one or the other.",
        );
      }
      expect(mocks.acquireRestoreLock).not.toHaveBeenCalled();
      expect(mocks.restoreBackupOffline).not.toHaveBeenCalled();
    });

    function pendingRestore(replaced: readonly string[], extra: Record<string, unknown> = {}) {
      return {
        recordPath: RECORD_PATH,
        unreadable: false,
        followsUnreadable: false,
        databasePaths: pendingPaths,
        findReplacedDatabases: async () => [...replaced],
        classifyDatabases: async () => ({
          unchanged: pendingPaths.filter((databasePath) => !replaced.includes(databasePath)),
          replaced: [...replaced],
          uncertain: [],
        }),
        finish: mocks.finishRestore,
        ...extra,
      };
    }

    it("does not guess which databases a record that cannot be read named", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.findPendingRestore.mockResolvedValue(pendingRestore([], { unreadable: true, databasePaths: [] }));

      await expect(runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"])).rejects.toThrow(
        `The unfinished restore was not cleared, because its record ${RECORD_PATH} cannot say which databases it replaced. ` +
          "Run the restore again if you still want it, check the data, then delete that record yourself; that marks no upgrade backup as out of date.",
      );
      expect(mocks.recordDataRestored).not.toHaveBeenCalled();
      expect(mocks.finishRestore).not.toHaveBeenCalled();
    });

    it("does not clear a restore that followed a record that could not say which databases it replaced", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.findPendingRestore.mockResolvedValue(pendingRestore(pendingPaths, { followsUnreadable: true }));

      await expect(runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"])).rejects.toThrow(
        "The unfinished restore was not cleared, because it followed an earlier restore whose record cannot say which databases it replaced. " +
          `Run the restore again to finish it, check the data, then delete ${RECORD_PATH} yourself; that marks no upgrade backup as out of date.`,
      );
      expect(mocks.recordDataRestored).not.toHaveBeenCalled();
      expect(mocks.finishRestore).not.toHaveBeenCalled();
    });

    it("refuses a database that is neither the file the restore found nor the complete copy it was writing", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.findPendingRestore.mockResolvedValue(
        pendingRestore([], {
          classifyDatabases: async () => ({ unchanged: [], replaced: [], uncertain: pendingPaths }),
        }),
      );

      await expect(runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"])).rejects.toThrow(
        `The unfinished restore was not cleared, because ${pendingPaths[0]} is neither the file the restore found nor the complete copy it was writing, as a restore cut off while copying it leaves it. Run the restore again to finish it. ` +
          `If you can no longer run it, check the data, then delete ${RECORD_PATH} yourself.`,
      );
      expect(mocks.recordDataRestored).not.toHaveBeenCalled();
      expect(mocks.finishRestore).not.toHaveBeenCalled();
    });

    it("records a database the unfinished restore replaced as restored, then removes its record, under the lock", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.probeGatewayAddress.mockImplementation(async () => {
        mocks.order.push("check address");
        return { state: "stopped" };
      });
      mocks.findPendingRestore.mockResolvedValue(pendingRestore(pendingPaths));

      await runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"]);

      expect(mocks.findPendingRestore).toHaveBeenCalledWith(path.resolve("C:/goat/root"));
      expect(mocks.order).toEqual([
        "acquire lock",
        "check address",
        "confirm lock",
        `record restore beside ${pendingPaths[0]}`,
        "finish unfinished-restore record",
        "release lock",
      ]);
      expect(JSON.parse(output.join(""))).toEqual({ cleared: true, recordedAsRestored: pendingPaths, unchanged: [] });
      expect(mocks.restoreBackupOffline).not.toHaveBeenCalled();
    });

    it("leaves the upgrade backups of a database the restore never replaced as they were", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.findPendingRestore.mockResolvedValue(pendingRestore([]));

      await runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"]);

      expect(mocks.recordDataRestored).not.toHaveBeenCalled();
      expect(mocks.finishRestore).toHaveBeenCalledTimes(1);
      expect(JSON.parse(output.join(""))).toEqual({ cleared: true, recordedAsRestored: [], unchanged: pendingPaths });
    });

    it("says GoatCitadel still will not start when the restore cannot be recorded", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.findPendingRestore.mockResolvedValue(pendingRestore(pendingPaths));
      mocks.recordDataRestored.mockRejectedValue(new Error("Could not record the restore in data. ENOSPC"));

      await expect(runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"])).rejects.toThrow(
        "Could not clear the unfinished restore, so GoatCitadel still will not start. Could not record the restore in data. ENOSPC",
      );
      expect(mocks.finishRestore).not.toHaveBeenCalled();
    });

    it("says so when no restore is unfinished", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";

      await runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"]);

      expect(JSON.parse(output.join(""))).toEqual({ cleared: false });
      expect(mocks.recordDataRestored).not.toHaveBeenCalled();
    });

    it("refuses while the SQLite recovery folder may hold a database that is out of place", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.findSqliteRestoreRecovery.mockResolvedValue({
        path: "C:/goat/root/.goatcitadel-sqlite-restore",
        state: "holds_files",
      });
      mocks.findPendingRestore.mockResolvedValue(pendingRestore(pendingPaths));

      await expect(runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"])).rejects.toThrow(
        "The unfinished restore was not cleared, because its SQLite recovery folder is still there. It left C:/goat/root/.goatcitadel-sqlite-restore. Then run this again.",
      );
      expect(mocks.recordDataRestored).not.toHaveBeenCalled();
      expect(mocks.finishRestore).not.toHaveBeenCalled();
      expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
    });

    it("refuses while GoatCitadel is running", async () => {
      process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
      mocks.probeGatewayAddress.mockResolvedValue({ state: "answering", origin: "http://127.0.0.1:8787" });

      await expect(runOfflineBackupCommand("restore", ["--clear-pending", "--confirm"])).rejects.toThrow(
        "GoatCitadel is still running",
      );
      expect(mocks.findPendingRestore).not.toHaveBeenCalled();
    });
  });

  it("verifies backups without resolving a writable root", async () => {
    mocks.verifyBackupOffline.mockResolvedValue({ ok: true, entries: 2 });

    await runOfflineBackupCommand("verify", ["--file", "backup.zip"]);

    expect(mocks.verifyBackupOffline).toHaveBeenCalledWith({ filePath: "backup.zip" });
    expect(JSON.parse(output.join(""))).toEqual({ ok: true, entries: 2 });
    await expect(runOfflineBackupCommand("verify", [])).rejects.toThrow("Missing required --file <path>");
  });

  it("resolves the nearest repo marker before falling back for unknown commands", async () => {
    const cwd = path.join("C:", "repo", "apps", "gateway");
    const repoRoot = path.resolve(cwd, "..");
    cwdSpy.mockReturnValue(cwd);
    mocks.repoHasConfigMarker.mockImplementation((candidate: string) => candidate === repoRoot);
    mocks.restoreBackupOffline.mockResolvedValue({ restored: true });

    await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);

    expect(mocks.restoreBackupOffline).toHaveBeenCalledWith(expect.objectContaining({ rootDir: repoRoot }));

    mocks.repoHasConfigMarker.mockReturnValue(false);
    await expect(runOfflineBackupCommand(undefined, [])).rejects.toThrow("Unknown backup command");
  });
});
