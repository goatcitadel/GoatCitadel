import { describe, expect, it } from "vitest";
import { AgentAccessSchema } from "./agent-access.js";

const refuses = (value: unknown) => expect(AgentAccessSchema.safeParse(value).success).toBe(false);

describe("agent access settings", () => {
  it("keeps an empty only list, which means none", () => {
    expect(AgentAccessSchema.parse({ tools: { mode: "only" }, skills: { mode: "only" } })).toEqual({
      tools: { mode: "only", groups: [], names: [], deny: [], alwaysAsk: [] },
      skills: { mode: "only", ids: [], always: [] },
    });
  });

  it("refuses a list that its mode would ignore", () => {
    refuses({ tools: { mode: "inherit", names: ["fs.read"] } });
    refuses({ tools: { mode: "inherit", groups: ["files"] } });
    refuses({ skills: { mode: "inherit", ids: ["bundled:review"] } });
  });

  it("refuses an always-loaded skill that the list leaves out", () => {
    refuses({ skills: { mode: "only", ids: ["bundled:a"], always: ["bundled:b"] } });
    expect(AgentAccessSchema.safeParse({ skills: { mode: "inherit", always: ["bundled:b"] } }).success).toBe(true);
  });

  it.each(["project.files.save", "project.*", "*", "*.save", "p*files.l*t"])(
    "refuses to ask each time for %s, which has no approval step",
    (pattern) => refuses({ tools: { mode: "inherit", alwaysAsk: [pattern] } }),
  );

  it.each(["project.files.delete", "fs.*", "project.files.save.*", "*read*x"])(
    "can ask each time for %s",
    (pattern) => {
      expect(AgentAccessSchema.safeParse({ tools: { mode: "inherit", alwaysAsk: [pattern] } }).success).toBe(true);
    },
  );

  it("refuses unknown settings, groups and memory modes", () => {
    refuses({ grants: ["shell.exec"] });
    refuses({ tools: { mode: "only", groups: ["core"] } });
    refuses({ memory: "on" });
  });

  it("refuses lists too long to keep with every message", () => {
    refuses({ tools: { mode: "only", names: Array.from({ length: 200 }, (_, i) => `mcp.${"x".repeat(100)}.${i}`) } });
  });
});
