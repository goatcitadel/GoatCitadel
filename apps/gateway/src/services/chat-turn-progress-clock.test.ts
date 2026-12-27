import { describe, expect, it } from "vitest";
import {
  createTurnProgressClock,
  creditTurnProgressClock,
  describeTurnCeiling,
  readTurnCeiling,
  renewTurnDeadline,
} from "./chat-turn-progress-clock.js";

const MINUTE_MS = 60_000;
const LIMITS = { maxMinutes: 10, maxToolCalls: 10 };
const NO_LIMITS = [{}, { maxMinutes: null, maxToolCalls: null }];
const WINDOW_MS = 100_000;

describe("chat turn progress clock", () => {
  it("restarts the turn clock only when a tool returned something new", () => {
    const clock = createTurnProgressClock(LIMITS, 0);
    const renewed = renewTurnDeadline({
      clock,
      deadline: 100_000,
      windowMs: WINDOW_MS,
      productiveToolRuns: 1,
      now: 90_000,
    });
    expect(renewed.deadline).toBe(190_000);
    const idle = renewTurnDeadline({
      clock: renewed.clock,
      deadline: renewed.deadline,
      windowMs: WINDOW_MS,
      productiveToolRuns: 1,
      now: 150_000,
    });
    expect(idle.deadline).toBe(190_000);
    expect(clock.productiveToolRuns).toBe(0);
  });

  it("never shortens the turn clock, and leaves the running step its full time when a limit is close", () => {
    const clock = createTurnProgressClock(LIMITS, 0);
    const base = { clock, windowMs: WINDOW_MS, productiveToolRuns: 1 };
    expect(renewTurnDeadline({ ...base, deadline: 300_000, now: 10_000 }).deadline).toBe(300_000);
    expect(renewTurnDeadline({ ...base, deadline: 590_000, now: 580_000 }).deadline).toBe(680_000);
  });

  it.each(NO_LIMITS)("never stops a turn on time or tool calls without a limit: %j", (limits) => {
    const clock = createTurnProgressClock(limits, 0);
    expect(readTurnCeiling({ clock, toolRunsUsed: 1_000_000, now: 365 * 24 * 60 * MINUTE_MS })).toBeUndefined();
  });

  it("starts no new work once a limit the user set is reached", () => {
    const clock = createTurnProgressClock(LIMITS, 0);
    expect(readTurnCeiling({ clock, toolRunsUsed: 9, now: 10 * MINUTE_MS - 1 })).toBeUndefined();
    expect(readTurnCeiling({ clock, toolRunsUsed: 9, now: 10 * MINUTE_MS })).toBe("time");
    expect(readTurnCeiling({ clock, toolRunsUsed: 10, now: 0 })).toBe("tool_runs");
    expect(readTurnCeiling({ clock, toolRunsUsed: 10, now: 10 * MINUTE_MS })).toBe("time");
  });

  it("gives a one-minute limit its whole minute", () => {
    const clock = createTurnProgressClock({ maxMinutes: 1 }, 0);
    expect(readTurnCeiling({ clock, toolRunsUsed: 1, now: 59_999 })).toBeUndefined();
    expect(readTurnCeiling({ clock, toolRunsUsed: 1, now: 60_000 })).toBe("time");
  });

  it.each([
    ["time", { maxMinutes: 30 }, "30 minutes"],
    ["time", { maxMinutes: 1 }, "1 minute"],
    ["tool_runs", { maxToolCalls: 1200 }, "1,200 tool calls"],
    ["tool_runs", { maxToolCalls: 1 }, "1 tool call"],
  ] as const)("says the %s limit %j was the user's own", (ceiling, limits, amount) => {
    expect(describeTurnCeiling(ceiling, limits)).toBe(
      `This reply reached the limit you set (${amount}) before the work was finished.`,
    );
  });

  it("says a goal's limit stopped the reply, also for a turn without totals", () => {
    expect(describeTurnCeiling("spend")).toBe("This goal used up the limit you set before the work was finished.");
  });

  it("gives back the time a browser errand took", () => {
    const clock = creditTurnProgressClock(createTurnProgressClock(LIMITS, 0), 500_000);
    expect(readTurnCeiling({ clock, toolRunsUsed: 0, now: 1_000_000 })).toBeUndefined();
    expect(readTurnCeiling({ clock, toolRunsUsed: 0, now: 1_100_000 })).toBe("time");
  });
});
