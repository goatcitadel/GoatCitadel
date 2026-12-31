import { describe, expect, it } from "vitest";
import type { CapabilityCatalogEntry, LoadedSkill } from "@goatcitadel/contracts";
import { resolveCallableSkillActivation, resolveCallableSkillSelection } from "./callable-skill-activation.js";

const active = skill("extra:active", "active", ["activate-me"]);
const inactive = skill("extra:inactive", "inactive", ["inactive-keyword"]);

describe("resolveCallableSkillActivation", () => {
  it.each(["legacy", "shadow", "ranked"] as const)("keeps test-writing requests in %s mode", (mode) => {
    const coding = skill("bundled:coding", "coding", ["test"]);
    const { decision } = resolveCallableSkillSelection(
      {
        request: { text: "Write test: assert an empty array returns zero." },
        loadedSkills: [coding],
        callableCatalog: [catalogSkill(coding, true, "approved")],
        inspectableCatalog: [],
      },
      { mode },
    );
    expect(decision.selected.map((item) => item.skillId)).toEqual(["bundled:coding"]);
  });

  it.each(["legacy", "ranked"] as const)(
    "loads an agent's own skills without calling them the user's in %s mode",
    (mode) => {
      const { decision } = resolveCallableSkillSelection(
        {
          request: { text: "Hello there" },
          loadedSkills: [active],
          callableCatalog: [catalogSkill(active, true, "approved")],
          inspectableCatalog: [],
        },
        { mode, alwaysSkillIds: ["extra:active", "extra:missing"] },
      );
      expect(decision.selected.map((item) => item.skillId)).toEqual(["extra:active"]);
      expect(decision.reasons.active).toEqual(["agent_always"]);
      expect(decision.blocked).toEqual([]);
    },
  );

  it("ignores test labels and negated tool requests without losing real skill matches", () => {
    const skills = [skill("bundled:coding", "coding", ["test"]), skill("bundled:mcp-vetter", "mcp-vetter", ["tool"])];
    const select = (text: string) =>
      resolveCallableSkillActivation({
        request: { text },
        loadedSkills: skills,
        callableCatalog: skills.map((item) => catalogSkill(item, true, "approved")),
        inspectableCatalog: [],
      }).selected.map((item) => item.skillId);
    expect(select("Local Qwen test. Without tools, add 217 and 326.")).toEqual([]);
    expect(select("Without tools, test the parser")).toEqual(["bundled:coding"]);
    expect(select("Review an MCP tool")).toEqual(["bundled:mcp-vetter"]);
    expect(select("$bundled:coding without tools")).toEqual(["bundled:coding"]);
  });

  it("selects only skills present in the callable catalog", () => {
    const result = resolve({ text: "activate-me inactive-keyword" });

    expect(result.selected.map((item) => item.skillId)).toEqual(["extra:active"]);
    expect(result.selected.some((item) => item.skillId === "extra:inactive")).toBe(false);
  });

  it.each([
    ["extra:inactive", "inactive skill id"],
    ["skill:extra:inactive", "inactive capability id"],
    ["candidate-1", "candidate id"],
    ["candidate:candidate-1:version-1", "candidate capability id"],
  ])("blocks explicit noncallable %s (%s)", (token) => {
    const result = resolve({ text: "", explicitSkills: [token] });

    expect(result.selected).toEqual([]);
    expect(result.blocked).toContainEqual({ skill: token, reason: "skill_not_callable" });
  });

  it("normalizes callable capability and skill IDs to the loaded skill name", () => {
    for (const explicit of ["extra:active", "skill:extra:active"]) {
      expect(resolve({ text: "", explicitSkills: [explicit] }).selected.map((item) => item.skillId)).toEqual([
        "extra:active",
      ]);
    }
  });

  it("treats a $skillId mention in the text as an explicit callable activation", () => {
    const result = resolve({ text: "$extra:active help with this page" });

    expect(result.selected.map((item) => item.skillId)).toEqual(["extra:active"]);
    expect(result.reasons.active).toEqual(["explicit"]);
  });

  it("distinguishes a named skill from a filename after use", () => {
    expect(resolve({ text: "Use active.md for the answer" }).selected).toEqual([]);
    expect(resolve({ text: "Use inactive.md for the answer" }).blocked).toEqual([]);
    expect(resolve({ text: "Use active to read notes/inactive-keyword.txt" }).reasons.active).toEqual(["explicit"]);
  });

  it("ignores $ tokens that are not a skill id at a token start", () => {
    const result = resolve({ text: "echo $active; price$extra:active" });

    expect(result.selected).toEqual([]);
    expect(result.blocked).toEqual([]);
  });
});

function resolve(request: { text: string; explicitSkills?: string[] }) {
  return resolveCallableSkillActivation({
    request,
    loadedSkills: [active, inactive],
    callableCatalog: [catalogSkill(active, true, "approved")],
    inspectableCatalog: [
      catalogSkill(active, true, "approved"),
      catalogSkill(inactive, false, "candidate"),
      {
        capabilityId: "candidate:candidate-1:version-1",
        kind: "candidate_skill",
        category: "community_imported",
        title: "candidate one",
        summary: "inactive candidate",
        callable: false,
        lifecycleState: "candidate",
        candidateId: "candidate-1",
      },
    ],
  });
}

function skill(skillId: string, name: string, keywords: string[]): LoadedSkill {
  return {
    skillId,
    name,
    source: "extra",
    dir: `/skills/${name}`,
    declaredTools: [],
    requires: [],
    keywords,
    instructionBody: `${name} instructions`,
    mtime: "2026-07-14T00:00:00.000Z",
  };
}

function catalogSkill(
  loaded: LoadedSkill,
  callable: boolean,
  lifecycleState: "approved" | "candidate",
): CapabilityCatalogEntry {
  return {
    capabilityId: `skill:${loaded.skillId}`,
    kind: "skill",
    category: "community_imported",
    title: loaded.name,
    summary: loaded.instructionBody,
    callable,
    lifecycleState,
    skillId: loaded.skillId,
  };
}
