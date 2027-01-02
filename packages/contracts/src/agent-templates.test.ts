import { describe, expect, it } from "vitest";
import { AgentAppearanceSchema, AgentSpecialistSchema, AGENT_TEMPLATES, BUILTIN_AGENT_PROFILES } from "./index.js";

describe("agent templates", () => {
  it("offers eight ways of working beside the built-in roles", () => {
    expect(AGENT_TEMPLATES.map(({ name }) => name)).toEqual([
      "Technical Writer",
      "Data Analyst",
      "Code Reviewer",
      "Customer Support",
      "Project Manager",
      "Content Planner",
      "Documentation Specialist",
      "Personal Productivity",
    ]);
    const roles = new Set(BUILTIN_AGENT_PROFILES.map(({ roleId }) => roleId));
    expect(AGENT_TEMPLATES.filter(({ id }) => roles.has(id) || id === "goatherder")).toEqual([]);
  });

  it.each(AGENT_TEMPLATES.map((template) => [template.name, template] as const))(
    "%s fills in instructions and nothing that grants or switches something on",
    (_name, template) => {
      expect(Object.keys(template).sort()).toEqual(
        ["appearance", "id", "name", "specialist", "specialties", "summary", "title"].sort(),
      );
      expect(AgentSpecialistSchema.parse(template.specialist)).toEqual(template.specialist);
      expect(AgentAppearanceSchema.parse(template.appearance)).toEqual(template.appearance);
    },
  );

  it("gives each its own method, checks, limits and result", () => {
    for (const field of Object.keys(AgentSpecialistSchema.shape) as (keyof typeof AgentSpecialistSchema.shape)[])
      expect(new Set(AGENT_TEMPLATES.map(({ specialist }) => specialist[field])).size).toBe(AGENT_TEMPLATES.length);
  });
});
