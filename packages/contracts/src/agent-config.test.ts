import { describe, expect, it } from "vitest";
import { agentConfigFromProfile, AgentConfigSchema, changedAgentConfigFields } from "./agent-config.js";
import { BUILTIN_AGENT_PROFILES } from "./agents.js";

const seed = BUILTIN_AGENT_PROFILES[0]!;
const profile = { ...seed, specialistSource: "builtin" as const };

describe("agent configuration", () => {
  it("says a built-in without its own instructions follows the shipped ones, and keeps custom text", () => {
    expect(agentConfigFromProfile(profile).specialist).toBeNull();
    expect(agentConfigFromProfile({ ...profile, specialistSource: "custom" }).specialist).toEqual(seed.specialist);
  });

  it("treats an unset preset field and an empty list as the same thing", () => {
    const empty = { knowledgeAttachmentIds: [], presetLabel: undefined };
    expect(agentConfigFromProfile({ ...profile, presetDefaults: empty }).presetDefaults).toBeNull();
    const framed = { promptFraming: "Check it." };
    expect(
      changedAgentConfigFields(
        agentConfigFromProfile({ ...profile, presetDefaults: framed }),
        agentConfigFromProfile({ ...profile, presetDefaults: { ...framed, ...empty } }),
      ),
    ).toEqual([]);
  });

  it("names only the fields that changed", () => {
    const before = agentConfigFromProfile(profile);
    expect(changedAgentConfigFields(before, { ...before, title: "Lead", aliases: ["lead"] })).toEqual([
      "title",
      "aliases",
    ]);
  });

  it("leaves unset access out of a version and names it when it changes", () => {
    const before = agentConfigFromProfile(profile);
    expect("access" in before).toBe(false);
    const after = agentConfigFromProfile({ ...profile, access: { memory: "off" } });
    expect(changedAgentConfigFields(before, after)).toEqual(["access"]);
    expect(changedAgentConfigFields(after, before)).toEqual(["access"]);
    expect(changedAgentConfigFields(before, before)).toEqual([]);
  });

  it("leaves an unset model and unset run limits out of a version", () => {
    const before = agentConfigFromProfile(profile);
    expect("model" in before || "limits" in before).toBe(false);
    const after = agentConfigFromProfile({ ...profile, model: { thinkingLevel: "deep" }, limits: { minutes: 5 } });
    expect(changedAgentConfigFields(before, after)).toEqual(["model", "limits"]);
  });

  it("keeps an icon or a color, and leaves both out when unset", () => {
    const before = agentConfigFromProfile(profile);
    expect("appearance" in before).toBe(false);
    const after = agentConfigFromProfile({ ...profile, appearance: { icon: "shield", tint: "teal" } });
    expect(changedAgentConfigFields(before, after)).toEqual(["appearance"]);
    for (const appearance of [{}, { icon: "https://example.com/a.png" }, { tint: "#ff0000" }]) {
      expect(AgentConfigSchema.safeParse({ ...before, appearance }).success).toBe(false);
    }
  });

  it("refuses settings that nothing enforces yet", () => {
    const config = agentConfigFromProfile(profile);
    expect(AgentConfigSchema.safeParse({ ...config, delegation: { maxWorkers: 1 } }).success).toBe(false);
    expect(
      AgentConfigSchema.safeParse({ ...config, presetDefaults: { runVariableSchema: { version: "other" } } }).success,
    ).toBe(false);
  });
});
