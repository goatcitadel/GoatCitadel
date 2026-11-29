import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT, type RuntimeRepairSweepSnapshot } from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import {
  DESKTOP_WATCHDOG_LOG_FILE,
  DESKTOP_WATCHDOG_LOG_READ_BYTES,
  desktopWatchdogLogPath,
  readDesktopRestarts,
  withDesktopRestarts,
} from "./runtime-repair-desktop-restarts.js";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const HOUR = 60 * 60_000;

/** A line exactly as GatewayWatchdogLog writes it (C# round-trip time with seven fraction digits and an offset). */
function watchdogLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    at: "2026-11-28T11:00:00.0000000+00:00",
    action: "restart",
    reason: "Runtime degraded: gateway not ready, UI ready.",
    attempt: 1,
    maxAttempts: 3,
    hostProcessId: 4242,
    ...overrides,
  });
}

let root: string;
let log: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-desktop-restarts-"));
  log = path.join(root, DESKTOP_WATCHDOG_LOG_FILE);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("desktopWatchdogLogPath", () => {
  it("finds the log beside the launcher's startup-failure file", () => {
    const failureFile = path.join(root, "runtime", "logs", "gateway-startup-failure.json");
    expect(desktopWatchdogLogPath(failureFile)).toBe(path.join(root, "runtime", "logs", DESKTOP_WATCHDOG_LOG_FILE));
  });

  it("finds nothing without a launcher path or for a path outside <install>/runtime/logs", () => {
    expect(desktopWatchdogLogPath(undefined)).toBeUndefined();
    expect(desktopWatchdogLogPath("  ")).toBeUndefined();
    expect(desktopWatchdogLogPath(path.join(root, "elsewhere", "gateway-startup-failure.json"))).toBeUndefined();
    expect(desktopWatchdogLogPath(path.join(root, "runtime", "logs", "other.json"))).toBeUndefined();
  });
});

describe("readDesktopRestarts", () => {
  it("reports no log at all when the launcher did not start this Gateway", async () => {
    expect(await readDesktopRestarts(undefined, NOW)).toEqual({
      state: "unsupported",
      entries: [],
      windowDays: 7,
      skippedLines: 0,
    });
  });

  it("reports no restarts when the watchdog never wrote its log", async () => {
    expect(await readDesktopRestarts(log, NOW)).toMatchObject({ state: "available", entries: [], skippedLines: 0 });
  });

  it("lists restarts and give-ups newest first, in UTC, without the host's process id", async () => {
    await fs.writeFile(
      log,
      [
        watchdogLine(),
        watchdogLine({ at: "2026-11-28T11:30:00.1234567+00:00", attempt: 2 }),
        watchdogLine({
          at: "2026-11-28T13:40:00.0000000+02:00",
          action: "give_up",
          reason: "It stopped responding 3 times in 10 minutes.",
          attempt: 3,
        }),
      ].join("\r\n") + "\r\n",
    );
    const result = await readDesktopRestarts(log, NOW);
    expect(result.state).toBe("available");
    expect(result.skippedLines).toBe(0);
    expect(result.entries).toEqual([
      {
        at: "2026-11-28T11:40:00.000Z",
        action: "give_up",
        attempt: 3,
        maxAttempts: 3,
        reason: "It stopped responding 3 times in 10 minutes.",
      },
      {
        at: "2026-11-28T11:30:00.123Z",
        action: "restart",
        attempt: 2,
        maxAttempts: 3,
        reason: "Runtime degraded: gateway not ready, UI ready.",
      },
      {
        at: "2026-11-28T11:00:00.000Z",
        action: "restart",
        attempt: 1,
        maxAttempts: 3,
        reason: "Runtime degraded: gateway not ready, UI ready.",
      },
    ]);
  });

  it("leaves out and counts lines that are not watchdog records", async () => {
    await fs.writeFile(
      log,
      [
        "not json",
        "[1,2]",
        watchdogLine({ schemaVersion: 2 }),
        watchdogLine({ action: "stop" }),
        watchdogLine({ at: "yesterday-ish" }),
        watchdogLine({ attempt: -1 }),
        watchdogLine({ maxAttempts: 1.5 }),
        watchdogLine({ reason: 42 }),
        watchdogLine({ reason: "x".repeat(5_000) }),
        watchdogLine(),
      ].join("\n"),
    );
    const result = await readDesktopRestarts(log, NOW);
    expect(result.entries).toHaveLength(1);
    expect(result.skippedLines).toBe(9);
  });

  it("shows only the last 7 days, and at most the newest 20 entries", async () => {
    const lines = [watchdogLine({ at: new Date(NOW - 8 * 24 * HOUR).toISOString() })];
    for (let index = 0; index < RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT + 5; index += 1) {
      lines.push(watchdogLine({ at: new Date(NOW - (index + 1) * HOUR).toISOString() }));
    }
    await fs.writeFile(log, lines.join("\n"));
    const result = await readDesktopRestarts(log, NOW);
    expect(result.entries).toHaveLength(RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT);
    expect(result.entries[0]?.at).toBe(new Date(NOW - HOUR).toISOString());
    // An old entry is outside the window, not a damaged line.
    expect(result.skippedLines).toBe(0);
  });

  it("leaves out a record dated after now, so it can't push real restarts out of the list", async () => {
    await fs.writeFile(
      log,
      [
        watchdogLine({ at: new Date(NOW + HOUR).toISOString(), attempt: 3 }),
        watchdogLine({ at: new Date(NOW).toISOString(), attempt: 2 }),
      ].join("\n"),
    );
    const result = await readDesktopRestarts(log, NOW);
    // The window includes now itself; the future record is outside it, not a damaged line.
    expect(result.entries.map((entry) => entry.attempt)).toEqual([2]);
    expect(result.skippedLines).toBe(0);
  });

  it("reads only the newest part of an oversized log and drops the line it starts inside", async () => {
    const filler = `${"#".repeat(DESKTOP_WATCHDOG_LOG_READ_BYTES + 1024)}\n`;
    await fs.writeFile(log, `${filler}${watchdogLine()}\n`);
    const result = await readDesktopRestarts(log, NOW);
    expect(result).toMatchObject({ state: "available", skippedLines: 0 });
    expect(result.entries).toHaveLength(1);
  });

  it("removes home folders from the reason and keeps it short and on one line", async () => {
    await fs.writeFile(
      log,
      [
        watchdogLine({ reason: "Could not read C:\\Users\\Jane Doe\\AppData\\Local\\GoatCitadel\\runtime\nstatus." }),
        watchdogLine({ at: "2026-11-28T11:05:00.0000000+00:00", reason: "y".repeat(400) }),
      ].join("\n"),
    );
    const [long, homed] = (await readDesktopRestarts(log, NOW)).entries;
    expect(homed?.reason).toBe("Could not read ~\\AppData\\Local\\GoatCitadel\\runtime status.");
    expect(long?.reason).toHaveLength(300);
    expect(long?.reason.endsWith("…")).toBe(true);
  });

  it("says the log could not be read instead of reporting no restarts, and logs only an error code", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      await fs.mkdir(log);
      expect(await readDesktopRestarts(log, NOW)).toMatchObject({ state: "unreadable", entries: [] });
      expect(warn).toHaveBeenCalledWith("runtime repair could not read the desktop restart log", { code: "ENOTFILE" });
      // The log's path can name the operator's home folder, so it is never logged.
      expect(JSON.stringify(warn.mock.calls)).not.toContain(root);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("withDesktopRestarts", () => {
  const snapshot: RuntimeRepairSweepSnapshot = {
    mode: "detect_only",
    ready: true,
    automatic: {
      enabled: false,
      blockedBy: "flag_off",
      attemptsLastHour: 0,
      maxPerHour: 5,
      maxPerRun: 1,
      maxAgeHours: 24,
      workflows: [],
    },
    settingsProblems: [],
    detectors: [],
    open: [],
    recentlyCleared: [],
  };

  it("adds the restarts to the sweep's snapshot, reading the log again on each request", async () => {
    expect((await withDesktopRestarts(snapshot, log, NOW)).desktopRestarts).toMatchObject({ entries: [] });
    await fs.writeFile(log, `${watchdogLine()}\n`);
    const withRestart = await withDesktopRestarts(snapshot, log, NOW);
    expect(withRestart).toMatchObject({ mode: "detect_only", ready: true });
    expect(withRestart.desktopRestarts?.entries).toHaveLength(1);
  });

  it("marks the restarts unsupported when the launcher did not start this Gateway", async () => {
    expect((await withDesktopRestarts(snapshot, undefined, NOW)).desktopRestarts?.state).toBe("unsupported");
  });
});
