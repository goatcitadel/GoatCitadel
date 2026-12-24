import { describe, expect, it } from "vitest";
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
    expect(describeResetTime(at(23, 15), NOW)).toMatch(/^today at .*3/);
    expect(describeRetryTime(at(23, 15), NOW)).toMatch(/^at .*3/);
    expect(describeRetryTime(at(24, 0), NOW)).toMatch(/^tomorrow at /);
    expect(describeResetTime(at(28, 9), NOW)).toMatch(/28.* at .*9/);
    expect(describeResetTime(at(22, 23), NOW)).toMatch(/^yesterday at /);
  });
});
