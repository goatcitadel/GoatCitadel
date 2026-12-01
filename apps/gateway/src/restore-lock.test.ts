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

/** Writes a marker as another process would have left it. */
async function writeMarker(
  rootDir: string,
  holder: "restore" | "gateway",
  pid: number,
  hostname = os.hostname(),
): Promise<string> {
  const lockDir = path.join(rootDir, RESTORE_LOCK_DIRECTORY);
  await fs.mkdir(lockDir, { recursive: true });
  const markerPath = path.join(lockDir, `${holder}-${pid}-0badc0de.lock`);
  await fs.writeFile(
    markerPath,
    `${JSON.stringify({ holder, pid, hostname, startedAt: "2026-11-30T12:00:00.000Z" })}\n`,
  );
  return markerPath;
}

const onlyDeadPidIsGone = { isProcessAlive: (pid: number) => pid !== DEAD_PID };

describe("restore lock", () => {
  it("refuses a second restore while the first holds the lock, and allows one after release", async () => {
    const rootDir = await makeRoot();
    const first = await acquireRestoreLock(rootDir);

    await expect(acquireRestoreLock(rootDir)).rejects.toThrow(
      /^Another backup restore is already running for this data \(process \d+, started .+\)\. Wait for it to finish, then try again\. If no restore is running, try again in five minutes or delete .+restore-\d+-[0-9a-f]{8}\.lock first\.$/u,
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
        /^A backup restore is replacing this data \(process \d+, started .+\), so GoatCitadel stopped before opening it\. Start GoatCitadel again once the restore finishes\. If no restore is running, start it again in five minutes or delete .+ first\.$/u,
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
        /^GoatCitadel is running with this data \(process \d+, started .+\)\. Stop it first \(goatcitadel stop, or quit the desktop app\), then restore\. If GoatCitadel is not running, try again in five minutes or delete .+gateway-\d+-[0-9a-f]{8}\.lock first\.$/u,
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
      `A backup restore is replacing this data (process ${DEAD_PID} on another-host, started 2026-11-30T12:00:00.000Z)`,
    );
    await expect(fs.stat(foreign)).resolves.toBeTruthy();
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

  it("clears any lock left unrefreshed for five minutes, even one from another computer", async () => {
    const rootDir = await makeRoot();
    const foreign = await writeMarker(rootDir, "restore", process.pid, "another-host");
    const unreadable = await writeMarker(rootDir, "gateway", process.pid);
    await fs.writeFile(unreadable, "");
    const longAgo = new Date(Date.now() - MARKER_STALE_AFTER_MS - 60_000);
    await fs.utimes(foreign, longAgo, longAgo);
    await fs.utimes(unreadable, longAgo, longAgo);

    const lock = await acquireRestoreLock(rootDir);
    await lock.release();

    expect(await listMarkers(rootDir)).toEqual([]);
  });

  it("clears a lock written before this process started under the same process id", async () => {
    const rootDir = await makeRoot();
    // Written 2026-11-30T12:00Z, before this test process started.
    const reused = await writeMarker(rootDir, "gateway", process.pid);

    const lock = await acquireRestoreLock(rootDir);
    await lock.release();

    await expect(fs.stat(reused)).rejects.toMatchObject({ code: "ENOENT" });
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
