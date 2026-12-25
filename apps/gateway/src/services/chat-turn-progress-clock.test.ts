import { describe, expect, it } from "vitest";
import {
  createTurnProgressClock,
  creditTurnProgressClock,
  describeTurnCeiling,
  readTurnCeiling,
  renewTurnDeadline,
  TURN_FINAL_ANSWER_RESERVE_MS,
} from "./chat-turn-progress-clock.js";

const LIMITS = { totalBudgetMs: 1_000_000, totalToolRuns: 10 };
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

  it("never moves the deadline past the total, and never shortens it", () => {
    const clock = createTurnProgressClock(LIMITS, 0);
    const base = { clock, windowMs: WINDOW_MS, productiveToolRuns: 1 };
    expect(renewTurnDeadline({ ...base, deadline: 960_000, now: 950_000 }).deadline).toBe(1_000_000);
    expect(renewTurnDeadline({ ...base, deadline: 300_000, now: 10_000 }).deadline).toBe(300_000);
  });

  it("stops new work while the last model call and the final answer still fit", () => {
    const clock = createTurnProgressClock(LIMITS, 0);
    const read = (now: number, toolRunsUsed: number) =>
      readTurnCeiling({ clock, toolRunsUsed, completionTimeoutMs: 40_000, now });
    const lastStart = 1_000_000 - 40_000 - TURN_FINAL_ANSWER_RESERVE_MS;
    expect(read(lastStart - 1, 9)).toBeUndefined();
    expect(read(lastStart, 9)).toBe("time");
    expect(read(0, 10)).toBe("tool_runs");
  });

  it("says a goal's limit stopped the reply, also for a turn without totals", () => {
    expect(describeTurnCeiling("spend")).toBe("This goal used up the limit you set before the work was finished.");
  });

  it("gives back the time a browser errand took", () => {
    const clock = creditTurnProgressClock(createTurnProgressClock(LIMITS, 0), 500_000);
    expect(readTurnCeiling({ clock, toolRunsUsed: 0, completionTimeoutMs: 40_000, now: 1_000_000 })).toBeUndefined();
  });
});
