import {
  TOOLS_EVERY_AGENT_KEEPS,
  AgentAccessSchema,
  agentMemoryAccess,
  agentSkillAllowed,
  type AgentAccessInput,
} from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import {
  agentLimitsLayer,
  ceilingOf,
  chatMemorySetting,
  narrowMemoryMode,
  turnAgentCeiling,
  withTurnAgentLimits,
  withTurnNoteOwner,
} from "./agent-access-runtime.js";

const layer = (access: AgentAccessInput) =>
  agentLimitsLayer({ access: AgentAccessSchema.parse(access) }, { agentId: "qa", revision: 3 });

describe("an agent's saved limits", () => {
  it("become one layer that names the agent's version", () => {
    const limits = layer({
      tools: { mode: "only", groups: ["memory"], names: ["fs.read"], deny: ["memory.write"], alwaysAsk: ["fs.*"] },
      skills: { mode: "only", ids: ["bundled:qa"] },
      memory: "read_only",
    })!;
    expect(limits).toMatchObject({
      source: "agent:qa@3",
      deny: ["memory.write"],
      alwaysAsk: ["fs.*"],
      skills: ["bundled:qa"],
      memory: "read_only",
    });
    expect(limits.allow).toEqual(expect.arrayContaining([...TOOLS_EVERY_AGENT_KEEPS, "fs.read", "memory.search"]));
    expect(limits.allow).not.toContain("shell.exec");
  });

  it("limit nothing when nothing is limited", () => {
    expect(agentLimitsLayer({}, { agentId: "qa", revision: 3 })).toBeUndefined();
    const run = { toolCalls: 3 };
    expect(agentLimitsLayer({ limits: run }, { agentId: "qa", revision: 3 })).toMatchObject({ run });
    expect(layer({ tools: { mode: "inherit" }, skills: { mode: "inherit", always: ["bundled:qa"] } })).toBeUndefined();
  });

  it("keep an empty list as no skills, not every skill", () => {
    const ceiling = ceilingOf(layer({ skills: { mode: "only" } }));
    expect(agentSkillAllowed(ceiling, "bundled:qa")).toBe(false);
  });

  it("add to a parent's limits and never replace them", () => {
    const parent = ceilingOf(layer({ memory: "read_only" }))!;
    const limits = layer({ skills: { mode: "only", ids: ["bundled:qa"] } });
    const turn = { featureAdmission: { references: { agent: { limits } as never } } };
    const ceiling = turnAgentCeiling({ agentCeiling: parent }, turn);
    expect(ceiling?.layers).toHaveLength(2);
    expect(agentMemoryAccess(ceiling)).toEqual({ read: true, write: false });
    expect(withTurnAgentLimits({ operatorId: "me" }, turn)).toMatchObject({ operatorId: "me", agentCeiling: {} });
    const plain = { operatorId: "me" };
    expect(withTurnAgentLimits(plain, {})).toBe(plain);
  });

  it("name whose notes a turn may use, from the admitted agent and never from the request", () => {
    const agent = { agentId: "qa", limits: layer({ memory: "own" }) } as never;
    expect(ceilingOf(layer({ memory: "own" }))?.layers[0]).toMatchObject({ memory: "own", memoryOwner: "qa" });
    const claimed = { operatorId: "me", memoryOwnerAgentId: "someone-else" };
    expect(withTurnNoteOwner(claimed, { featureAdmission: { references: { agent } } })).toEqual({
      operatorId: "me",
      memoryOwnerAgentId: "qa",
    });
    // A worker, a turn without an agent, and a test of an agent get nobody's notes.
    expect(withTurnNoteOwner(claimed, {})).toEqual({ operatorId: "me" });
    const agentTest = {} as never;
    expect(withTurnNoteOwner(claimed, { featureAdmission: { references: { agent, agentTest } } })).toEqual({
      operatorId: "me",
    });
  });

  it("deny when they can't be read", () => {
    const ceiling = turnAgentCeiling({ agentCeiling: { version: 9 } as never }, {});
    expect(agentSkillAllowed(ceiling, "bundled:qa")).toBe(false);
    expect(narrowMemoryMode("on", ceiling)).toBe("off");
  });

  it.each([
    ["on", undefined, "on"],
    ["auto", "read_only", "read_only"],
    ["on", "off", "off"],
    ["on", "own", "off"],
    ["off", "read_only", "off"],
  ] as const)("narrow a chat's memory from %s with %s to %s", (mode, memory, expected) => {
    expect(narrowMemoryMode(mode, ceilingOf(layer({ memory })))).toBe(expected);
  });

  it("never become a chat's saved setting", () => {
    expect((["auto", "on", "off", "read_only"] as const).map(chatMemorySetting)).toEqual(["auto", "on", "off", "auto"]);
  });
});
