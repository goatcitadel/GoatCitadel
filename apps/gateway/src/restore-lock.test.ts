import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MARKER_REFRESH_MS,
  MARKER_STALE_AFTER_MS,
  RESTORE_LOCK_DIRECTORY,
  RestoreInProgressError,
  acquireRestoreLock,
  claimGatewayRun,
  isProcessAlive,
} from "./restore-lock.js";
import { readOperatorSummary } from "./startup-errors.js";

const tempRoots: string[] = [];
const DEAD_PID = 2_000_000_001;

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-restore-lock-"));
  tempRoots.push(dir);
  return dir;
}

async function listMarkers(rootDir: string): Promise<string[]> {
  return (await fs.readdir(path.join(rootDir, RESTORE_LOCK_DIRECTORY)).catch(() => [] as string[])).sort();
}

/** The process id namespace a marker from this test process records, if any (Linux only). */
const ownPidNamespace =
  process.platform === "linux" ? await fs.readlink("/proc/self/ns/pid").catch(() => undefined) : undefined;

/** Writes a marker as another process would have left it. */
async function writeMarker(
  rootDir: string,
  holder: "restore" | "gateway",
  pid: number,
  hostname = os.hostname(),
  fields: { startedAt?: string; pidNamespace?: string | null; windowsCreationTime?: string | undefined } = {},
): Promise<string> {
  const lockDir = path.join(rootDir, RESTORE_LOCK_DIRECTORY);
  await fs.mkdir(lockDir, { recursive: true });
  const markerPath = path.join(lockDir, `${holder}-${pid}-0badc0de.lock`);
  // Like this process wrote it, unless the test says otherwise; null leaves the namespace out.
  const pidNamespace = fields.pidNamespace === undefined ? ownPidNamespace : (fields.pidNamespace ?? undefined);
  await fs.writeFile(
    markerPath,
    `${JSON.stringify({
      holder,
      pid,
      hostname,
      startedAt: fields.startedAt ?? "2026-11-30T12:00:00.000Z",
      windowsCreationTime: fields.windowsCreationTime,
      ...(pidNamespace ? { pidNamespace } : {}),
    })}\n`,
  );
  return markerPath;
}

const onlyDeadPidIsGone = {
  isProcessAlive: (pid: number) => pid !== DEAD_PID,
  // Fake PIDs have no relationship to the processes on the test machine.
  windowsCreationTime: async () => undefined,
};

describe("restore lock", () => {
  it("refuses a second restore while the first holds the lock, and allows one after release", async () => {
    const rootDir = await makeRoot();
    const first = await acquireRestoreLock(rootDir);

    await expect(acquireRestoreLock(rootDir)).rejects.toThrow(
      /^Another backup restore is already running for this data \(process \d+, started .+\)\. Wait for it to finish, then try again\. If no restore is running, delete .+restore-\d+-[0-9a-f]{8}\.lock, then try again\.$/u,
    );
    // The refused restore leaves nothing behind.
    expect(await listMarkers(rootDir)).toEqual([path.basename(first.markerPath)]);

    await first.release();
    expect(await listMarkers(rootDir)).toEqual([]);
    const second = await acquireRestoreLock(rootDir);
    await second.release();
  });

  it("records who holds the lock and when it was taken", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir);
    try {
      expect(path.dirname(lock.markerPath)).toBe(path.join(rootDir, RESTORE_LOCK_DIRECTORY));
      const record = JSON.parse(await fs.readFile(lock.markerPath, "utf8")) as Record<string, unknown>;
      expect(record).toEqual({
        holder: "restore",
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
        ...(ownPidNamespace ? { pidNamespace: ownPidNamespace } : {}),
        ...(process.platform === "win32" ? { windowsCreationTime: expect.stringMatching(/^\d{18}$/u) } : {}),
      });
    } finally {
      await lock.release();
    }
  });

  it("refuses a Gateway start while a restore holds the lock, with a plain-words summary", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir);
    try {
      const refusal = await claimGatewayRun(rootDir).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(RestoreInProgressError);
      expect((refusal as Error).message).toMatch(
        /^A backup restore is replacing this data \(process \d+, started .+\), so GoatCitadel stopped before opening it\. Start GoatCitadel again once the restore finishes\. If no restore is running, delete .+\.lock, then start it again\.$/u,
      );
      expect(readOperatorSummary(refusal)).toBe(
        "A backup restore is replacing your data, so GoatCitadel did not start. Press Retry once the restore finishes. Open Logs for details.",
      );
      expect(await listMarkers(rootDir)).toEqual([path.basename(lock.markerPath)]);
    } finally {
      await lock.release();
    }
  });

  it("refuses a restore while a Gateway uses the data, and lets Gateways share it", async () => {
    const rootDir = await makeRoot();
    const firstStart = await claimGatewayRun(rootDir);
    const secondStart = await claimGatewayRun(rootDir);
    try {
      await expect(acquireRestoreLock(rootDir)).rejects.toThrow(
        /^GoatCitadel is running with this data \(process \d+, started .+\)\. Stop it first \(goatcitadel stop, or quit the desktop app\), then restore\. If GoatCitadel is not running, delete .+gateway-\d+-[0-9a-f]{8}\.lock, then try again\.$/u,
      );
    } finally {
      await firstStart.release();
      await secondStart.release();
    }
    const lock = await acquireRestoreLock(rootDir);
    await lock.release();
  });

  it("ignores and clears a lock whose process is gone", async () => {
    const rootDir = await makeRoot();
    const staleRestore = await writeMarker(rootDir, "restore", DEAD_PID);
    const staleStart = await writeMarker(rootDir, "gateway", DEAD_PID);

    const start = await claimGatewayRun(rootDir, onlyDeadPidIsGone);
    await start.release();
    const lock = await acquireRestoreLock(rootDir, onlyDeadPidIsGone);
    await lock.release();

    await expect(fs.stat(staleRestore)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(staleStart)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("treats a lock taken on another computer or container as held", async () => {
    const rootDir = await makeRoot();
    const foreign = await writeMarker(rootDir, "restore", DEAD_PID, "another-host");

    await expect(claimGatewayRun(rootDir, onlyDeadPidIsGone)).rejects.toThrow(
      `A backup restore is replacing this data (process ${DEAD_PID} on another-host, started 2026-11-30T12:00:00.000Z), ` +
        "so GoatCitadel stopped before opening it. Start GoatCitadel again once the restore finishes. " +
        `If no restore is running, start it again in five minutes or delete ${foreign} first.`,
    );
    await expect(fs.stat(foreign)).resolves.toBeTruthy();
  });

  it("keeps a lock from this computer while its process runs, however long since its refresh", async () => {
    const rootDir = await makeRoot();
    // A restore or Gateway busy with long synchronous work, such as a SQLite check, misses refreshes.
    const busyRestore = await writeMarker(rootDir, "restore", 4242);
    const busyStart = await writeMarker(path.join(rootDir, "other"), "gateway", 4243);
    const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
    await fs.utimes(busyRestore, longAgo, longAgo);
    await fs.utimes(busyStart, longAgo, longAgo);

    await expect(claimGatewayRun(rootDir, onlyDeadPidIsGone)).rejects.toBeInstanceOf(RestoreInProgressError);
    await expect(acquireRestoreLock(path.join(rootDir, "other"), onlyDeadPidIsGone)).rejects.toThrow(
      "GoatCitadel is running with this data (process 4243",
    );
    await expect(fs.stat(busyRestore)).resolves.toBeTruthy();
    await expect(fs.stat(busyStart)).resolves.toBeTruthy();
  });

  it.each([
    ["not json", "not json"],
    ["no hostname", JSON.stringify({ holder: "restore", pid: DEAD_PID })],
  ])("treats a recent lock record it cannot read (%s) as held", async (_label, content) => {
    const rootDir = await makeRoot();
    const markerPath = await writeMarker(rootDir, "restore", DEAD_PID);
    await fs.writeFile(markerPath, content);

    await expect(claimGatewayRun(rootDir, onlyDeadPidIsGone)).rejects.toThrow(
      `A backup restore is replacing this data (process ${DEAD_PID})`,
    );
  });

  it("ignores, but keeps, a lock left unrefreshed for five minutes when its process can't be checked from here", async () => {
    const rootDir = await makeRoot();
    const foreign = await writeMarker(rootDir, "restore", process.pid, "another-host");
    const unreadable = await writeMarker(rootDir, "gateway", process.pid);
    await fs.writeFile(unreadable, "");
    const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
    await fs.utimes(foreign, longAgo, longAgo);
    await fs.utimes(unreadable, longAgo, longAgo);

    const lock = await acquireRestoreLock(rootDir);
    await lock.release();

    expect(await listMarkers(rootDir)).toEqual([path.basename(unreadable), path.basename(foreign)].sort());
  });

  it("counts an expired lock again once its holder refreshes it, even right after a restore checked", async () => {
    const rootDir = await makeRoot();
    // A Gateway on another computer that was only held up, for instance by a sleeping laptop.
    const heldUp = await writeMarker(rootDir, "gateway", DEAD_PID, "another-host");
    const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
    await fs.utimes(heldUp, longAgo, longAgo);
    const lock = await acquireRestoreLock(rootDir, onlyDeadPidIsGone);
    try {
      const now = new Date();
      await fs.utimes(heldUp, now, now);

      await expect(lock.confirm()).rejects.toThrow(
        `GoatCitadel is running with this data (process ${DEAD_PID} on another-host`,
      );
      await expect(fs.stat(heldUp)).resolves.toBeTruthy();
    } finally {
      await lock.release();
    }
  });

  it("clears a lock written before this process started under the same process id", async () => {
    const rootDir = await makeRoot();
    const beforeThisProcess = new Date(Date.now() - process.uptime() * 1000 - 60_000).toISOString();
    const reused = await writeMarker(rootDir, "gateway", process.pid, os.hostname(), {
      startedAt: beforeThisProcess,
      ...(process.platform === "win32" ? { windowsCreationTime: "130000000000000000" } : {}),
    });

    const lock = await acquireRestoreLock(rootDir);
    await lock.release();

    await expect(fs.stat(reused)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["gateway", "restore"] as const)("clears a %s marker when Windows reassigned its PID", async (holder) => {
    const rootDir = await makeRoot();
    const original = "134250420000000000";
    const current = "134250420000000001";
    const stale = await writeMarker(rootDir, holder, 4242, os.hostname(), { windowsCreationTime: original });
    const query = vi.fn(async () => current);
    const lock = await acquireRestoreLock(rootDir, { ...onlyDeadPidIsGone, windowsCreationTime: query });
    try {
      expect(query).toHaveBeenCalledWith(4242);
      await expect(fs.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      // A different, live marker must still block publication on the final check.
      await writeMarker(rootDir, "gateway", 4242, os.hostname(), { windowsCreationTime: current });
      await expect(lock.confirm()).rejects.toThrow("GoatCitadel is running");
    } finally {
      await lock.release();
    }
  });

  it.runIf(process.platform === "win32")(
    "distinguishes a previous Windows PID owner from the live child using its creation time",
    async () => {
      const rootDir = await makeRoot();
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true, timeout: 15_000 });
      await once(child, "spawn");
      const closed = once(child, "close");
      try {
        const pid = child.pid!;
        const past = new Date(Date.now() - 60_000).toISOString();
        const stale = await writeMarker(rootDir, "gateway", pid, os.hostname(), {
          startedAt: past,
          windowsCreationTime: "130000000000000000",
        });
        const lock = await acquireRestoreLock(rootDir);
        await lock.release();
        await expect(fs.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
        // A legacy marker has no independent process identity, even if its clock was behind.
        await writeMarker(rootDir, "gateway", pid, os.hostname(), { startedAt: past });
        await expect(acquireRestoreLock(rootDir)).rejects.toThrow("GoatCitadel is running");
        expect(child.exitCode).toBeNull();
      } finally {
        child.stdin.end();
        await closed;
      }
    },
    20_000,
  );

  it.each(["restore", "gateway"] as const)("keeps a live %s across a backward clock step", async (holder) => {
    const rootDir = await makeRoot();
    const creation = "134250420000000000";
    const marker = await writeMarker(rootDir, holder, 4242, os.hostname(), {
      startedAt: "2020-01-01T00:00:00.000Z",
      windowsCreationTime: creation,
    });
    const options = { ...onlyDeadPidIsGone, windowsCreationTime: async () => creation };
    if (holder === "restore") {
      await expect(claimGatewayRun(rootDir, options)).rejects.toBeInstanceOf(RestoreInProgressError);
    }
    await expect(acquireRestoreLock(rootDir, options)).rejects.toThrow(/restore|GoatCitadel is running/u);
    await expect(fs.stat(marker)).resolves.toBeTruthy();
  });

  it("requires a valid creation identity on both sides before clearing a live PID", async () => {
    const rootDir = await makeRoot();
    const marker = await writeMarker(rootDir, "restore", 4242, os.hostname(), {
      windowsCreationTime: "134250420000000000",
    });
    for (const observed of [undefined, "", "malformed", "0"]) {
      await expect(
        claimGatewayRun(rootDir, { ...onlyDeadPidIsGone, windowsCreationTime: async () => observed }),
      ).rejects.toBeInstanceOf(RestoreInProgressError);
    }
    for (const recorded of [undefined, "malformed", "0"]) {
      await writeMarker(rootDir, "restore", 4242, os.hostname(), {
        startedAt: "2020-01-01T00:00:00.000Z",
        windowsCreationTime: recorded,
      });
      await expect(
        claimGatewayRun(rootDir, { ...onlyDeadPidIsGone, windowsCreationTime: async () => "134250420000000001" }),
      ).rejects.toBeInstanceOf(RestoreInProgressError);
    }
    await expect(fs.stat(marker)).resolves.toBeTruthy();
  });

  it("does not use a local process time for a foreign or malformed marker", async () => {
    const rootDir = await makeRoot();
    const start = vi.fn(async () => "134250420000000001");
    const options = { ...onlyDeadPidIsGone, windowsCreationTime: start };
    const identity = { windowsCreationTime: "134250420000000000" };
    const foreign = await writeMarker(rootDir, "gateway", 4242, "remote", identity);
    const malformed = await writeMarker(rootDir, "gateway", 4243, os.hostname(), { ...identity, startedAt: "2020" });
    await expect(acquireRestoreLock(rootDir, options)).rejects.toThrow("GoatCitadel is running");
    expect(start).not.toHaveBeenCalled();
    expect(await listMarkers(rootDir)).toEqual([path.basename(foreign), path.basename(malformed)]);
  });

  it("refreshes a held lock so it does not go stale", async () => {
    const rootDir = await makeRoot();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lock = await acquireRestoreLock(rootDir);
      const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
      await fs.utimes(lock.markerPath, longAgo, longAgo);

      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await vi.waitFor(async () => {
        expect(Date.now() - (await fs.stat(lock.markerPath)).mtimeMs).toBeLessThan(MARKER_REFRESH_MS);
      });
      await expect(claimGatewayRun(rootDir)).rejects.toBeInstanceOf(RestoreInProgressError);
      await lock.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("judges a marker from another process id namespace by its refresh, even under this hostname", async () => {
    const rootDir = await makeRoot();
    // Another container sharing this hostname: its process ids mean nothing here.
    const otherContainer = await writeMarker(rootDir, "restore", DEAD_PID, os.hostname(), {
      pidNamespace: "pid:[1]",
    });

    await expect(claimGatewayRun(rootDir, onlyDeadPidIsGone)).rejects.toThrow(
      `If no restore is running, start it again in five minutes or delete ${otherContainer} first.`,
    );
    await expect(fs.stat(otherContainer)).resolves.toBeTruthy();

    const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
    await fs.utimes(otherContainer, longAgo, longAgo);
    const start = await claimGatewayRun(rootDir, onlyDeadPidIsGone);
    await start.release();
    await expect(fs.stat(otherContainer)).resolves.toBeTruthy();
  });

  it("on Linux, judges markers by their refresh when this process cannot read its namespace", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const readlink = vi.spyOn(fs, "readlink").mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }));
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    try {
      // A fresh copy of the module, so it reads the namespace under this platform.
      vi.resetModules();
      const fresh = await import("./restore-lock.js");
      const rootDir = await makeRoot();
      // Another container sharing this hostname, which could not read its namespace either.
      const otherContainer = await writeMarker(rootDir, "restore", DEAD_PID, os.hostname(), { pidNamespace: null });

      await expect(fresh.claimGatewayRun(rootDir, onlyDeadPidIsGone)).rejects.toThrow(
        `If no restore is running, start it again in five minutes or delete ${otherContainer} first.`,
      );
      await expect(fs.stat(otherContainer)).resolves.toBeTruthy();
    } finally {
      Object.defineProperty(process, "platform", platform);
      readlink.mockRestore();
      vi.resetModules();
    }
  });

  it("names its own marker after a refusal when it cannot remove it", async () => {
    const rootDir = await makeRoot();
    const restore = await acquireRestoreLock(rootDir);
    const rm = vi
      .spyOn(fs, "rm")
      .mockRejectedValueOnce(Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }));
    try {
      const refusal = await claimGatewayRun(rootDir).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(refusal).toBeInstanceOf(RestoreInProgressError);
      expect((refusal as Error).message).toMatch(
        /^A backup restore is replacing this data \(process \d+, started .+\), so GoatCitadel stopped before opening it\. .+, then start it again\. This process could not remove its own lock marker .+gateway-\d+-[0-9a-f]{8}\.lock \(EBUSY: resource busy\); later checks ignore it once this process exits\.$/u,
      );
    } finally {
      rm.mockRestore();
      await restore.release();
    }
  });

  it("reports a failing refresh once until a refresh succeeds again, and not after release", async () => {
    const rootDir = await makeRoot();
    const onRefreshError = vi.fn();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lock = await acquireRestoreLock(rootDir, { onRefreshError });
      const marker = await fs.readFile(lock.markerPath, "utf8");
      await fs.rm(lock.markerPath);

      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledTimes(1));
      expect((onRefreshError.mock.calls[0]![0] as NodeJS.ErrnoException).code).toBe("ENOENT");
      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onRefreshError).toHaveBeenCalledTimes(1);

      // A refresh that succeeds ends the run of failures, so the next failure is reported again. The
      // marker is put back already old, so only that refresh can make it new again.
      await fs.writeFile(lock.markerPath, marker);
      const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
      await fs.utimes(lock.markerPath, longAgo, longAgo);
      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await vi.waitFor(async () => {
        expect(Date.now() - (await fs.stat(lock.markerPath)).mtimeMs).toBeLessThan(MARKER_REFRESH_MS);
      });
      await fs.rm(lock.markerPath);
      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledTimes(2));

      await lock.release();
      vi.advanceTimersByTime(MARKER_REFRESH_MS * 2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onRefreshError).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps refreshing when the refresh report itself fails", async () => {
    const rootDir = await makeRoot();
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lock = await acquireRestoreLock(rootDir, {
        onRefreshError: () => {
          throw new Error("logger is gone");
        },
      });
      const marker = await fs.readFile(lock.markerPath, "utf8");
      await fs.rm(lock.markerPath);
      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await vi.waitFor(() =>
        expect(emitWarning).toHaveBeenCalledWith("Could not report a failed restore lock refresh: logger is gone"),
      );

      await fs.writeFile(lock.markerPath, marker);
      const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
      await fs.utimes(lock.markerPath, longAgo, longAgo);
      vi.advanceTimersByTime(MARKER_REFRESH_MS);
      await vi.waitFor(async () => {
        expect(Date.now() - (await fs.stat(lock.markerPath)).mtimeMs).toBeLessThan(MARKER_REFRESH_MS);
      });
      await lock.release();
    } finally {
      vi.useRealTimers();
      emitWarning.mockRestore();
    }
  });

  it("tries a failed release again on the next call", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir);
    // A folder in the marker's place makes the removal fail.
    await fs.rm(lock.markerPath);
    await fs.mkdir(lock.markerPath);
    await fs.writeFile(path.join(lock.markerPath, "held"), "");

    await expect(lock.release()).rejects.toBeTruthy();
    await fs.rm(lock.markerPath, { recursive: true });
    await fs.writeFile(lock.markerPath, "");

    await lock.release();
    await expect(fs.stat(lock.markerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("confirm refreshes a restore's marker while nothing else claims the data", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir);
    try {
      const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
      await fs.utimes(lock.markerPath, longAgo, longAgo);

      await lock.confirm();

      expect(Date.now() - (await fs.stat(lock.markerPath)).mtimeMs).toBeLessThan(MARKER_REFRESH_MS);
    } finally {
      await lock.release();
    }
  });

  it("confirm stops a restore whose marker was removed while it worked", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir);
    try {
      // As a Gateway on another computer does once the marker goes unrefreshed for five minutes.
      await fs.rm(lock.markerPath);

      await expect(lock.confirm()).rejects.toThrow(
        `This restore's lock marker ${lock.markerPath} was removed while the restore was getting ready, so the restore stopped before changing any data. Make sure GoatCitadel is stopped, then try again.`,
      );
    } finally {
      await lock.release();
    }
  });

  it("confirm stops a restore when a Gateway claimed the data meanwhile", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir, onlyDeadPidIsGone);
    try {
      await writeMarker(rootDir, "gateway", 4242);

      await expect(lock.confirm()).rejects.toThrow("GoatCitadel is running with this data (process 4242");
      await expect(fs.stat(lock.markerPath)).resolves.toBeTruthy();
    } finally {
      await lock.release();
    }
  });

  it("never lets a restore and a Gateway, or two restores, both go ahead at once", async () => {
    const rootDir = await makeRoot();
    for (let round = 0; round < 25; round += 1) {
      const pairs = [
        () => [acquireRestoreLock(rootDir), claimGatewayRun(rootDir)],
        () => [acquireRestoreLock(rootDir), acquireRestoreLock(rootDir)],
      ];
      for (const startPair of pairs) {
        const settled = await Promise.allSettled(startPair());
        expect(settled.filter((result) => result.status === "fulfilled").length).toBeLessThan(2);
        for (const result of settled) {
          if (result.status === "fulfilled") await result.value.release();
        }
      }
    }
    expect(await listMarkers(rootDir)).toEqual([]);
  });

  it("ignores files in the lock folder that are not locks", async () => {
    const rootDir = await makeRoot();
    await fs.mkdir(path.join(rootDir, RESTORE_LOCK_DIRECTORY), { recursive: true });
    await fs.writeFile(path.join(rootDir, RESTORE_LOCK_DIRECTORY, "notes.txt"), "hello");
    await fs.writeFile(path.join(rootDir, RESTORE_LOCK_DIRECTORY, "restore-1-0badc0de.lock.tmp"), "{}");

    const lock = await acquireRestoreLock(rootDir);
    await lock.release();
  });

  it("release can be called more than once", async () => {
    const rootDir = await makeRoot();
    const lock = await acquireRestoreLock(rootDir);
    await lock.release();
    await lock.release();
    expect(await listMarkers(rootDir)).toEqual([]);
  });

  it("knows this process is alive", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(DEAD_PID)).toBe(false);
  });
});
