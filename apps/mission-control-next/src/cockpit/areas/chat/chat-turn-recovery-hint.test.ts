import { describe, expect, it } from "vitest";
import { DAILY_SPENDING_RESET_NOTE, type ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { formatClockTime } from "@goatcitadel/mission-control-shared/content/format";
import { recoveryHint, shownFailureClass, spendingLimitHint } from "./chat-turn-recovery-hint";

const REASON = `Today's spending limit is reached. ${DAILY_SPENDING_RESET_NOTE}`;

describe("spendingLimitHint", () => {
  it("never offers to wait when the next day changes nothing", () => {
    const zero = "Your daily spending limit is $0, so paid models don't run.";
    expect(spendingLimitHint(zero, stoppedAt, false)).toBe(zero);
    expect(spendingLimitHint(zero, stoppedAt, true)).toBe("Change the limit, then use Retry.");
  });
  const stoppedAt = "2026-12-24T18:30:00.000Z";
  it("names the local time at which the UTC day ends", () => {
    expect(spendingLimitHint(REASON, stoppedAt, false, Date.parse("2026-12-24T19:00:00.000Z"))).toBe(
      `Raise or remove the limit, switch to a subscription or local model, or continue after ${formatClockTime("2026-12-25T00:00:00.000Z")}.`,
    );
  });
  it("does not repeat the ways forward when the reply already gives them", () => {
    expect(spendingLimitHint(REASON, stoppedAt, true, Date.parse("2026-12-24T19:00:00.000Z"))).toBe(
      `The day starts again at ${formatClockTime("2026-12-25T00:00:00.000Z")} your time.`,
    );
  });
  it("stops asking to wait once that day is over", () => {
    expect(spendingLimitHint(REASON, stoppedAt, true, Date.parse("2026-12-25T00:00:00.000Z"))).toBe(
      "A new day has started, so you can continue now.",
    );
  });
});

describe("a goal's own limit", () => {
  const stopped = (recommendedAction: string) =>
    ({
      trace: {
        startedAt: "2020-01-01T10:00:00.000Z",
        failure: { failureClass: "budget_exceeded", message: "x", recommendedAction },
      },
    }) as unknown as ChatThreadTurnRecord;
  it("is not mistaken for the daily spending limit", () => {
    expect(shownFailureClass(stopped("continue_from_partial"))).toBeUndefined();
    expect(shownFailureClass(stopped("change_spending_limit"))).toBe("budget_exceeded");
    expect(recoveryHint(stopped("continue_from_partial"), true)).toBe(
      "This goal used up the limit you set. Keep going on the goal allows more.",
    );
  });
});

describe("recoveryHint at the daily spending limit", () => {
  const turn = {
    trace: { startedAt: "2020-01-01T10:00:00.000Z", failure: { failureClass: "budget_exceeded", message: REASON } },
  } as unknown as ChatThreadTurnRecord;
  it("uses the day the answer stopped, and never suggests resending through a channel", () => {
    expect(recoveryHint(turn, true)).toContain("A new day has started");
    expect(recoveryHint(turn, false)).toContain("Run details");
  });
});

it("offers a new run after an agent's own limit, not a change to the Chat limits", () => {
  const failure = { failureClass: "turn_budget_exceeded", message: "x", replyStop: "agent_limit" };
  const turn = { trace: { startedAt: "2020-01-01T10:00:00.000Z", failure } } as unknown as ChatThreadTurnRecord;
  expect(recoveryHint(turn, true)).toBe("Ask GoatCitadel to continue. A new run starts with the agent's full limits.");
});
