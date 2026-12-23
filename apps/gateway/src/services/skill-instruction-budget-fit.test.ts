import { describe, expect, it } from "vitest";
import { keepSkillsWithinBudget, type BudgetedSkill } from "./skill-instruction-budget-fit.js";

const skill = (skillId: string, confidence: number, reasons = ["keyword"], requires: string[] = []): BudgetedSkill => ({
  skillId,
  name: skillId,
  confidence,
  reasons,
  requires,
});
const atMost = (count: number) => async (skills: readonly BudgetedSkill[]) => skills.length <= count;
const ids = (skills: readonly BudgetedSkill[]) => skills.map((entry) => entry.skillId);

describe("keepSkillsWithinBudget", () => {
  it("keeps every skill that fits, in order", async () => {
    const skills = [skill("a", 0.8), skill("b", 0.9)];
    expect(ids(await keepSkillsWithinBudget(skills, atMost(2)))).toEqual(["a", "b"]);
  });

  it("leaves out the least confident automatic match instead of all of them", async () => {
    const skills = [skill("a", 0.9), skill("b", 0.86), skill("c", 0.95)];
    expect(ids(await keepSkillsWithinBudget(skills, atMost(2)))).toEqual(["a", "c"]);
  });

  it("leaves out a skill that is too large on its own instead of the ones that fit", async () => {
    const withoutLarge = async (skills: readonly BudgetedSkill[]) => !skills.some((entry) => entry.skillId === "large");
    const skills = [skill("large", 0.95), skill("b", 0.91), skill("c", 0.85)];
    expect(ids(await keepSkillsWithinBudget(skills, withoutLarge))).toEqual(["b", "c"]);
  });

  it("never leaves out a skill the operator named", async () => {
    const skills = [skill("named", 0.1, ["explicit"]), skill("auto", 0.99)];
    expect(ids(await keepSkillsWithinBudget(skills, atMost(1)))).toEqual(["named"]);
    expect(ids(await keepSkillsWithinBudget(skills, atMost(0)))).toEqual(["named"]);
  });

  it("keeps nothing when automatic skills that need each other cannot fit", async () => {
    const skills = [skill("a", 0.9, ["keyword"], ["b"]), skill("b", 0.9, ["keyword"], ["a"])];
    expect(await keepSkillsWithinBudget(skills, atMost(1))).toEqual([]);
  });

  it("keeps a dependency while a kept skill needs it, and drops it afterwards", async () => {
    const base = skill("base", 0.1, ["dependency"]);
    const parent = skill("parent", 0.9, ["keyword"], ["base"]);
    expect(ids(await keepSkillsWithinBudget([base, parent, skill("other", 0.5)], atMost(2)))).toEqual([
      "base",
      "parent",
    ]);
    expect(ids(await keepSkillsWithinBudget([base, parent, skill("other", 0.95)], atMost(1)))).toEqual(["other"]);
  });
});
