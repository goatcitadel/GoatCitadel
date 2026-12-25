import { describe, expect, it } from "vitest";
import { CHANGE_PLAN_RUNTIME_FEATURE_FLAGS, FEATURE_FLAGS_PLAN_MAX, isChangePlanRequest } from "./change-plan.js";
import { FIRST_RUN_FEATURE_GROUPS, firstRunFeatureChoices } from "./first-run-features.js";

const plan = (count: number) => ({
  kind: "runtime_configuration",
  change: {
    operation: "feature_flags",
    flags: Object.fromEntries(CHANGE_PLAN_RUNTIME_FEATURE_FLAGS.slice(0, count).map((flag) => [flag, true])),
  },
});

describe("first-run feature choices", () => {
  it("cap accepts 16 flags and rejects 17", () => {
    expect(FEATURE_FLAGS_PLAN_MAX).toBe(16);
    expect(isChangePlanRequest(plan(16))).toBe(true);
    expect(isChangePlanRequest(plan(17))).toBe(false);
  });

  it("one plan can also carry the memory search choice, but never a service, address or key", () => {
    const withMemory = (memorySearch: unknown, count = 1) => {
      const base = plan(count);
      return { ...base, change: { ...base.change, memorySearch } };
    };
    expect(isChangePlanRequest(withMemory("local"))).toBe(true);
    expect(isChangePlanRequest(withMemory("off"))).toBe(true);
    expect(isChangePlanRequest(withMemory("remote"))).toBe(false);
    expect(isChangePlanRequest(withMemory({ provider: "remote", url: "https://e.example" }))).toBe(false);
    expect(isChangePlanRequest(withMemory(undefined))).toBe(false);
    // On its own the choice is the memory search setting, not a feature change.
    expect(isChangePlanRequest(withMemory("local", 0))).toBe(false);
  });

  it("every first-run group has at least one feature", () => {
    const choices = firstRunFeatureChoices();
    for (const group of FIRST_RUN_FEATURE_GROUPS) {
      expect(
        choices.some((choice) => choice.group === group.id),
        group.id,
      ).toBe(true);
    }
  });

  it("first-run features fit one plan", () => {
    const flags = firstRunFeatureChoices().map((choice) => choice.flag);
    expect(new Set(flags).size).toBe(flags.length);
    expect(flags.length).toBeLessThanOrEqual(FEATURE_FLAGS_PLAN_MAX);
    for (const flag of flags) expect(CHANGE_PLAN_RUNTIME_FEATURE_FLAGS).toContain(flag);
  });

  it("puts image and video generation in the media group", () => {
    const media = firstRunFeatureChoices()
      .filter((choice) => choice.group === "media")
      .map((choice) => choice.flag);
    expect(media).toEqual(["chatImageGenerationToolV1Enabled", "chatVideoGenerationV1Enabled"]);
  });

  it("keeps desktop errands off by default and the shipped features on", () => {
    const choices = firstRunFeatureChoices();
    expect(choices.find((choice) => choice.flag === "desktopErrandsV1Enabled")?.defaultEnabled).toBe(false);
    expect(
      choices.filter((choice) => choice.flag !== "desktopErrandsV1Enabled").every((choice) => choice.defaultEnabled),
    ).toBe(true);
  });
});
