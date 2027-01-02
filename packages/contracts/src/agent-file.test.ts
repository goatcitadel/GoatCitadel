import { describe, expect, it } from "vitest";
import { AgentConfigSchema, AgentFileConfigSchema, agentConfigFromFile, agentFileConfig } from "./index.js";

const config = AgentConfigSchema.parse({
  schemaVersion: 1,
  name: "Release checker",
  title: "Checks releases",
  summary: "Tries every upgrade.",
  specialties: ["Upgrades"],
  defaultTools: ["fs.read"],
  aliases: ["releases"],
  presetDefaults: { presetLabel: "Mine", knowledgeAttachmentIds: ["local-file-1"] },
  specialist: { whenToUse: "a", approach: "b", verification: "c", boundaries: "d", handoff: "e" },
  access: { tools: { mode: "only", groups: [], names: ["fs.read"], deny: ["fs.write"] }, memory: "off" },
  model: {
    providerId: "local",
    model: "small",
    thinkingLevel: "deep",
    fallbacks: [{ providerId: "cloud", model: "large", allowLocalToCloud: true }],
    allowLocalToCloud: true,
  },
  limits: { costUsd: 2 },
  appearance: { icon: "flask", tint: "teal" },
});

describe("agent file settings", () => {
  it("keep everything except the preset and the permission to leave this computer", () => {
    const shared = agentFileConfig(config);
    expect(JSON.stringify(shared)).not.toMatch(/allowLocalToCloud|local-file-1|preset/u);
    expect(agentConfigFromFile(shared)).toEqual({
      ...config,
      presetDefaults: null,
      model: {
        providerId: "local",
        model: "small",
        thinkingLevel: "deep",
        fallbacks: [{ providerId: "cloud", model: "large", allowLocalToCloud: false }],
      },
    });
    expect(agentFileConfig(agentConfigFromFile(shared))).toEqual(shared);
  });

  it("name every setting an agent has, so a new one can't slip into files or out of them unnoticed", () => {
    const leftOut = ["schemaVersion", "presetDefaults"];
    expect(Object.keys(AgentFileConfigSchema.shape).sort()).toEqual(
      Object.keys(AgentConfigSchema.shape)
        .filter((key) => !leftOut.includes(key))
        .sort(),
    );
  });

  it.each([
    ["a setting", { grants: ["fs.write"] }],
    ["a preset", { presetDefaults: null }],
    ["a tool setting", { access: { tools: { mode: "inherit", allow: ["*"] } } }],
    ["an instruction", { specialist: { ...config.specialist, system: "x" } }],
    ["the cloud permission", { model: { providerId: "a", model: "b", allowLocalToCloud: true } }],
    [
      "a backup's cloud permission",
      { model: { fallbacks: [{ providerId: "a", model: "b", allowLocalToCloud: false }] } },
    ],
  ])("refuse %s they don't have", (_name, extra) => {
    expect(AgentFileConfigSchema.safeParse({ ...agentFileConfig(config), ...extra }).success).toBe(false);
  });
});
