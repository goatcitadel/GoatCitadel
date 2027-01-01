import { describe, expect, it } from "vitest";
import { isNonActionableExchange } from "./non-actionable-exchange.js";

describe("isNonActionableExchange", () => {
  it.each([
    ["Calculate 213 + 462.", "213 + 462 = 675"],
    ["What is 13 times 9?", "13 times 9 is 117."],
    ["What is 96 divided by 8?", "96 divided by 8 is **12**."],
    ["What is 15 times 8?", "120"],
    ["What is 15 times 8?", "15 times 8 equals 120."],
    ["Reply with just READY.", "READY."],
    ["Without tools, what is the chemical symbol for gold? Reply with the symbol only.", "Au"],
    ["Without tools, how many sides does a hexagon have? Answer in one word.", "Six."],
  ])("recognizes a complete answer to %s", (prompt, answer) => {
    expect(isNonActionableExchange(prompt, answer)).toBe(true);
  });

  it.each([
    ["What is 13 times 9?", "117. I'll check back tomorrow."],
    ["Calculate 2 + 2 and remind me tomorrow.", "4"],
    ["Reply with just READY.", "READY. Let's meet later."],
    ["Without tools, please follow up tomorrow.", "OK"],
    ["What day should I send the report?", "Wednesday"],
    ["What is 2 + 2?", "4 = 4"],
    ["Remember to check by noon. Answer only with OK.", "OK"],
  ])("keeps a possible commitment for %s", (prompt, answer) => {
    expect(isNonActionableExchange(prompt, answer)).toBe(false);
  });
});
