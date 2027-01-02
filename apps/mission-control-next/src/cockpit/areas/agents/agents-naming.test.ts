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
  expect(rule({ tools: { mode: "only", names: ["time.now"] } })).toBe("Not for this agent");
  expect(rule({ tools: { mode: "inherit", deny: ["fs.write"] } })).toBe("1 of 2 tools");
  expect(rule({ tools: { mode: "inherit", alwaysAsk: ["fs.*"] } })).toBe("Asks you first");
});
