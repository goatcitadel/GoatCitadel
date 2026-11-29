import type { RuntimeRepairDesktopRestarts, RuntimeRepairSweepSnapshot } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { presentDesktopRestarts } from "./repairs-desktop-restarts-model";
import { buildRepairsPage } from "./repairs-page-model";

const log = (overrides: Partial<RuntimeRepairDesktopRestarts> = {}): RuntimeRepairDesktopRestarts => ({
  state: "available",
  entries: [],
  windowDays: 7,
  skippedLines: 0,
  ...overrides,
});

describe("presentDesktopRestarts", () => {
  it("hides the section when there is no log to read or nothing in it", () => {
    expect(presentDesktopRestarts(undefined)).toBeNull();
    expect(presentDesktopRestarts(log({ state: "unsupported" }))).toBeNull();
    expect(presentDesktopRestarts(log())).toBeNull();
  });

  it("presents restarts and give-ups in plain words, newest first as sent, with the raw reason as technical detail", () => {
    const page = presentDesktopRestarts(
      log({
        entries: [
          {
            at: "2026-11-28T11:20:00.000Z",
            action: "give_up",
            attempt: 3,
            maxAttempts: 3,
            reason: "It stopped responding 3 times in 30 minutes.",
          },
          {
            at: "2026-11-28T11:00:00.000Z",
            action: "restart",
            attempt: 2,
            maxAttempts: 3,
            reason: "health check timed out",
          },
        ],
      }),
    );
    expect(page?.description).toBe(
      "When GoatCitadel stopped responding, the Windows app restarted it. Last 7 days, newest first.",
    );
    expect(page?.note).toBe("");
    expect(page?.entries.map(({ summary, badge, detail, gaveUp }) => ({ summary, badge, detail, gaveUp }))).toEqual([
      {
        summary: "The desktop app stopped trying to restart GoatCitadel until it was started again.",
        badge: { label: "Gave up", tone: "failed" },
        detail: "After 3 restarts",
        gaveUp: true,
      },
      {
        summary: "GoatCitadel stopped responding, so the desktop app restarted it.",
        badge: { label: "Restarted", tone: "neutral" },
        detail: "Restart 2 of 3",
        gaveUp: false,
      },
    ]);
    expect(page?.entries[1]?.technical).toEqual([
      ["What it saw", "health check timed out"],
      ["Recorded", "2026-11-28T11:00:00.000Z"],
    ]);
    expect(new Set(page?.entries.map((entry) => entry.key)).size).toBe(2);
  });

  it("says a give-up with no restart in the watchdog's window was a startup failure, with no restart count", () => {
    const page = presentDesktopRestarts(
      log({
        entries: [{ at: "2026-11-28T11:00:00.000Z", action: "give_up", attempt: 0, maxAttempts: 3, reason: "" }],
      }),
    );
    // `attempt` counts restarts in the window and the limit is at least 1, so only a startup failure the launcher
    // marked as not worth retrying makes it give up at 0.
    expect(page?.entries[0]?.summary).toBe(
      "GoatCitadel couldn't start, and a restart wouldn't help, so the desktop app didn't restart it.",
    );
    expect(page?.entries[0]?.detail).toBe("");
    expect(page?.entries[0]?.technical).toEqual([["Recorded", "2026-11-28T11:00:00.000Z"]]);
  });

  it("says when the log couldn't be read, rather than hiding the section", () => {
    expect(presentDesktopRestarts(log({ state: "unreadable", windowDays: 1 }))).toEqual({
      description: "When GoatCitadel stopped responding, the Windows app restarted it. Last 1 day, newest first.",
      entries: [],
      note: "Couldn't read the desktop app's restart log this time.",
    });
  });

  it("says when some lines couldn't be read, even if nothing else in the window was readable", () => {
    expect(presentDesktopRestarts(log({ skippedLines: 2 }))?.note).toBe(
      "Some lines in the desktop app's restart log couldn't be read.",
    );
  });
});

describe("buildRepairsPage desktop restarts", () => {
  const snapshot: RuntimeRepairSweepSnapshot = {
    mode: "detect_only",
    ready: false,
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

  it("carries the restarts even before the first check, and none from a GoatCitadel that sends none", () => {
    const entries = [
      { at: "2026-11-28T11:00:00.000Z", action: "restart" as const, attempt: 1, maxAttempts: 3, reason: "x" },
    ];
    const page = buildRepairsPage({ ...snapshot, desktopRestarts: log({ entries }) });
    expect(page.state).toBe("first_check_pending");
    expect(page.desktopRestarts?.entries).toHaveLength(1);
    expect(buildRepairsPage(snapshot).desktopRestarts).toBeNull();
  });
});
