import { describe, expect, it } from "vitest";
import { IMPECCABLE_SKILL_ID } from "@goatcitadel/skills";
import { skillInstructionBudgetTokens } from "./chat-skill-activation.js";

describe("how much of a model's context skill instructions may take", () => {
  const skill = { skillId: "bundled:reports", instructionBytes: 30_000 };
  const design = { skillId: IMPECCABLE_SKILL_ID, instructionBytes: 30_000 };

  it("is an eighth of it, up to 4,096 tokens", () => {
    expect(skillInstructionBudgetTokens([skill], 16_384)).toBe(2_048);
    expect(skillInstructionBudgetTokens([skill], 1_000_000)).toBe(4_096);
  });

  it("counts a model with an unknown context as a small one", () => {
    expect(skillInstructionBudgetTokens([skill], undefined)).toBe(1_024);
  });

  it("adds the shipped design skill's own size, up to 32,768 tokens", () => {
    expect(skillInstructionBudgetTokens([skill, design], 1_000_000)).toBe(14_096);
    expect(skillInstructionBudgetTokens([{ ...design, instructionBytes: 3_000_000 }], 1_000_000)).toBe(32_768);
  });
});
