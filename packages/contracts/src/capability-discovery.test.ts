import { describe, expect, it } from "vitest";
import {
  CAPABILITY_DISCOVERY_LIMITS,
  parseCapabilityDescribeArgs,
  parseCapabilitySearchArgs,
} from "./capability-discovery.js";

describe("capability search arguments", () => {
  it("accepts one query plus up to four more, defaults to 8 results and caps at 20", () => {
    expect(parseCapabilitySearchArgs({ query: " calendar " })).toEqual({ queries: ["calendar"], limit: 8 });
    expect(parseCapabilitySearchArgs({ query: "a", additionalQueries: ["b", "c", "d", "e"], limit: 20 })).toEqual({
      queries: ["a", "b", "c", "d", "e"],
      limit: 20,
    });
    expect(CAPABILITY_DISCOVERY_LIMITS.queries).toBe(5);
  });

  it("refuses a sixth query, an out-of-range limit, extra keys and oversized text", () => {
    for (const args of [
      { query: "a", additionalQueries: ["b", "c", "d", "e", "f"] },
      { query: "a", limit: 0 },
      { query: "a", limit: 21 },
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
