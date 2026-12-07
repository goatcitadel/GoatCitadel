import { describe, expect, it } from "vitest";
import {
  CAPABILITY_DISCOVERY_LIMITS,
  parseCapabilityDescribeArgs,
  parseCapabilitySearchArgs,
} from "./capability-discovery.js";

describe("capability search arguments", () => {
  it("accepts one query plus up to seven more, defaults to 8 results and caps at 24", () => {
    expect(parseCapabilitySearchArgs({ query: " calendar " })).toEqual({ queries: ["calendar"], limit: 8 });
    const additionalQueries = ["b", "c", "d", "e", "f", "g", "h"];
    expect(parseCapabilitySearchArgs({ query: "a", additionalQueries, limit: 24 })).toEqual({
      queries: ["a", ...additionalQueries],
      limit: 24,
    });
    expect(CAPABILITY_DISCOVERY_LIMITS.queries).toBe(8);
  });

  it("leaves every query of a batch room for three results, whatever limit the model sends", () => {
    expect(parseCapabilitySearchArgs({ query: "a", additionalQueries: ["b", "c", "d", "e"], limit: 5 })?.limit).toBe(
      15,
    );
    expect(parseCapabilitySearchArgs({ query: "a", additionalQueries: ["b"] })?.limit).toBe(8);
    expect(parseCapabilitySearchArgs({ query: "a", limit: 1 })?.limit).toBe(1);
  });

  it("refuses a ninth query, an out-of-range limit, extra keys and oversized text", () => {
    for (const args of [
      { query: "a", additionalQueries: ["b", "c", "d", "e", "f", "g", "h", "i"] },
      { query: "a", limit: 0 },
      { query: "a", limit: 25 },
      { query: "a", limit: 2.5 },
      { query: "a", workspaceId: "other" },
      { query: "x".repeat(513) },
      { query: "a", additionalQueries: [" "] },
      { query: "a", additionalQueries: "b" },
      { query: " " },
      {},
    ]) {
      expect(parseCapabilitySearchArgs(args as Record<string, unknown>), JSON.stringify(args)).toBeUndefined();
    }
  });
});

describe("capability describe arguments", () => {
  it("accepts exactly one bounded tool id", () => {
    expect(parseCapabilityDescribeArgs({ toolId: " browser.search " })).toEqual({ toolId: "browser.search" });
    for (const args of [{}, { toolId: "" }, { toolId: "x".repeat(257) }, { toolId: "a", extra: true }, { toolId: 3 }]) {
      expect(parseCapabilityDescribeArgs(args as Record<string, unknown>), JSON.stringify(args)).toBeUndefined();
    }
  });
});
