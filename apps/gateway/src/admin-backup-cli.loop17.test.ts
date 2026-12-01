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
  order: [] as string[],
}));

vi.mock("./restore-lock.js", () => ({
  acquireRestoreLock: mocks.acquireRestoreLock,
}));

vi.mock("./services/pre-upgrade-backup.js", () => ({
  recordDataRestored: mocks.recordDataRestored,
}));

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
    mocks.restoreBackupOffline.mockImplementation(
      async (input: { beforeRuntimeWrite?: (databasePaths: readonly string[]) => Promise<void> }) => {
        mocks.order.push("check archive");
        await input.beforeRuntimeWrite?.(["data/index.db", "data/other.db"]);
        mocks.order.push("write data");
        return { restored: true };
      },
    );

    await runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"]);

    expect(mocks.acquireRestoreLock).toHaveBeenCalledWith(path.resolve("C:/goat/root"), {
      onRefreshError: expect.any(Function),
    });
    // Checking the archive can block long enough to stop the lock's refresh, so the lock is checked
    // again, and upgrade backups stop matching the data, before anything is written.
    expect(mocks.order).toEqual([
      "acquire lock",
      "check address",
      "check archive",
      "confirm lock",
      "record restore beside data/index.db",
      "record restore beside data/other.db",
      "write data",
      "release lock",
    ]);
  });

  it("writes nothing when the lock was lost while the archive was checked", async () => {
    process.env.GOATCITADEL_ROOT_DIR = "C:/goat/root";
    const lost = new Error("This restore's lock marker restore.lock was removed while the restore was getting ready");
    mocks.confirmRestoreLock.mockRejectedValue(lost);
    const written = vi.fn();
    mocks.restoreBackupOffline.mockImplementation(
      async (input: { beforeRuntimeWrite?: (databasePaths: readonly string[]) => Promise<void> }) => {
        await input.beforeRuntimeWrite?.(["data/index.db"]);
        written();
        return { restored: true };
      },
    );

    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip", "--confirm"])).rejects.toBe(lost);
    expect(mocks.recordDataRestored).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    expect(mocks.releaseRestoreLock).toHaveBeenCalledTimes(1);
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
    });
    expect(JSON.parse(output.join(""))).toEqual({ restored: true, filePath: "backup.zip" });

    await expect(runOfflineBackupCommand("restore", ["--confirm"])).rejects.toThrow("Missing required --file <path>");
    await expect(runOfflineBackupCommand("restore", ["--file", "backup.zip"])).rejects.toThrow(
      "Restore requires --confirm",
    );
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
