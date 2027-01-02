import { expect, it } from "vitest";
import { AgentAccessSchema, type AgentAccessInput, type CapabilityToolGroupItem } from "@goatcitadel/contracts";
import { groupRule, skillRule } from "./AgentsNaming";

const access = (input: AgentAccessInput) => ({ access: AgentAccessSchema.parse(input) });

it("names an agent at a skill only when its own settings name the skill", () => {
  expect(skillRule({}, "notes")).toBeUndefined();
  expect(skillRule(access({ skills: { mode: "inherit", always: ["notes"] } }), "notes")).toBe("Always loads it");
  expect(skillRule(access({ skills: { mode: "only", ids: ["notes"] } }), "notes")).toBe("Has it on its list");
  expect(skillRule(access({ skills: { mode: "only", ids: ["other"] } }), "notes")).toBeUndefined();
});

it("names an agent at a tool group only when its own settings change what it gets there", () => {
  const tool = (toolName: string) => ({ toolName, asks: "runs_freely" });
  const group = { groupId: "files", label: "Files", state: "on", tools: [tool("fs.read"), tool("fs.write")] };
  const rule = (input: AgentAccessInput) => groupRule(access(input), group as unknown as CapabilityToolGroupItem);
  expect(rule({ memory: "off" })).toBeUndefined();
  expect(rule({ tools: { mode: "only", groups: ["files"] } })).toBeUndefined();
  expect(rule({ tools: { mode: "inherit", deny: ["shell.*"] } })).toBeUndefined();
  expect(rule({ tools: { mode: "only", names: ["shell.exec"] } })).toBe("Not for this agent");
  expect(rule({ tools: { mode: "inherit", deny: ["fs.write"] } })).toBe("1 of 2 tools");
  expect(rule({ tools: { mode: "inherit", alwaysAsk: ["fs.*"] } })).toBe("Asks you first");
});

it("counts the tools every agent keeps, and notices one more tool that asks", () => {
  const group = (...tools: Array<[string, string]>) =>
    ({
      groupId: "core",
      label: "Core",
      state: "on",
      tools: tools.map(([toolName, asks]) => ({ toolName, asks })),
    }) as unknown as CapabilityToolGroupItem;
  const core = group(["time.now", "runs_freely"], ["core.extra", "runs_freely"]);
  expect(groupRule(access({ tools: { mode: "only", groups: ["files"] } }), core)).toBe("1 of 2 tools");
  const mixed = group(["a.one", "asks_first"], ["a.two", "runs_freely"], ["a.three", "runs_freely"]);
  const asking = (alwaysAsk: string[]) => groupRule(access({ tools: { mode: "inherit", alwaysAsk } }), mixed);
  expect(asking(["a.two"])).toBe("Asks you first for more of them");
  expect(asking(["a.one"])).toBeUndefined();
});

it("says when an agent's saved settings can't be read", () => {
  const damaged = { access: { tools: { mode: "only", groups: 3 }, skills: { mode: "only", ids: "notes" } } } as never;
  expect(skillRule(damaged, "notes")).toBe("Its own settings can't be read");
  expect(groupRule(damaged, { tools: [] } as never)).toBe("Its own settings can't be read");
});
