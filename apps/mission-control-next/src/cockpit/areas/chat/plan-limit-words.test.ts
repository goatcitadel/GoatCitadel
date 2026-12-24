import { describe, expect, it } from "vitest";
import { formatClockTime, formatDayMonth } from "@goatcitadel/mission-control-shared/content/format";
import { describeResetTime, describeRetryTime, planName } from "./plan-limit-words";

const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
const NOW = new Date(2026, 11, 23, 12).getTime();

describe("plan limit words", () => {
  it("names the subscription, then the provider, then nothing in particular", () => {
    expect(planName("openai-codex", "OpenAI Codex (ChatGPT OAuth)")).toBe("ChatGPT plan");
    expect(planName("claude-code-cli", undefined)).toBe("Claude plan");
    expect(planName("other", "Other AI")).toBe("Other AI");
    expect(planName(undefined, undefined)).toBe("Your plan");
  });

  it("says which day the limit resets, and leaves today off the button", () => {
    // The clock is written the reader's way (3:00 PM or 15:00), so the expected text is too.
    expect(describeResetTime(at(23, 15), NOW)).toBe(`today at ${formatClockTime(at(23, 15))}`);
    expect(describeRetryTime(at(23, 15), NOW)).toBe(`at ${formatClockTime(at(23, 15))}`);
    expect(describeRetryTime(at(24, 0), NOW)).toMatch(/^tomorrow at /);
    expect(describeResetTime(at(28, 9), NOW)).toBe(`${formatDayMonth(at(28, 9))} at ${formatClockTime(at(28, 9))}`);
    expect(describeResetTime(at(22, 23), NOW)).toMatch(/^yesterday at /);
  });
});
