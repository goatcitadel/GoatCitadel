import { describe, expect, it } from "vitest";
import { RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS } from "@goatcitadel/contracts";
import { RUNTIME_REPAIR_DEFAULT_SETTINGS, resolveRuntimeRepairSettings } from "./runtime-repair-settings.js";

describe("runtime repair settings", () => {
  it("uses the defaults when nothing is configured", () => {
    expect(resolveRuntimeRepairSettings(undefined)).toEqual({
      settings: RUNTIME_REPAIR_DEFAULT_SETTINGS,
      problems: [],
    });
    expect(RUNTIME_REPAIR_DEFAULT_SETTINGS.automaticRecovery).toEqual({
      workflows: [...RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS],
      maxPerRun: 1,
      maxPerHour: 5,
      maxAgeHours: 24,
    });
  });

  it("reads valid values", () => {
    const { settings, problems } = resolveRuntimeRepairSettings({
      resolvedWaitGraceMinutes: 5,
      orphanedWaitGraceMinutes: 10,
      noInboxGraceMinutes: 3,
      expiryLagMinutes: 2,
      extraTransientMarkers: ["  Warming Up  ", "warming up"],
      automaticRecovery: { workflows: ["chat.turn.execute"], maxPerRun: 2, maxPerHour: 10, maxAgeHours: 48 },
    });
    expect(problems).toEqual([]);
    expect(settings).toEqual({
      resolvedWaitGraceMs: 5 * 60_000,
      orphanedWaitGraceMs: 10 * 60_000,
      noInboxGraceMs: 3 * 60_000,
      expiryLagMs: 2 * 60_000,
      extraTransientMarkers: ["warming up"],
      automaticRecovery: { workflows: ["chat.turn.execute"], maxPerRun: 2, maxPerHour: 10, maxAgeHours: 48 },
    });
  });

  it("falls back per value and reports each problem", () => {
    const { settings, problems } = resolveRuntimeRepairSettings({
      resolvedWaitGraceMinutes: 0,
      expiryLagMinutes: "soon",
      extraTransientMarkers: ["ok marker", "x"],
      automaticRecovery: { maxPerRun: 50, maxPerHour: 2.5 },
      typo: true,
    });
    expect(settings.resolvedWaitGraceMs).toBe(RUNTIME_REPAIR_DEFAULT_SETTINGS.resolvedWaitGraceMs);
    expect(settings.expiryLagMs).toBe(RUNTIME_REPAIR_DEFAULT_SETTINGS.expiryLagMs);
    expect(settings.extraTransientMarkers).toEqual(["ok marker"]);
    expect(settings.automaticRecovery.maxPerRun).toBe(1);
    expect(settings.automaticRecovery.maxPerHour).toBe(5);
    expect(problems).toEqual([
      "Unknown setting typo ignored.",
      "resolvedWaitGraceMinutes must be a whole number from 1 to 60; using 2.",
      "expiryLagMinutes must be a whole number from 1 to 60; using 1.",
      "Each extraTransientMarkers entry must be 3 to 60 characters; skipped one.",
      "automaticRecovery.maxPerRun must be a whole number from 1 to 3; using 1.",
      "automaticRecovery.maxPerHour must be a whole number from 1 to 20; using 5.",
    ]);
  });

  it("only narrows the workflow list, never widens it", () => {
    const { settings, problems } = resolveRuntimeRepairSettings({
      automaticRecovery: { workflows: ["connector.delivery", "memory.maintenance", 7] },
    });
    expect(settings.automaticRecovery.workflows).toEqual(["memory.maintenance"]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("ignored an entry");
    expect(problems.join(" ")).not.toContain("connector.delivery");
  });

  it("allows an empty workflow list, which turns the recipe off", () => {
    expect(
      resolveRuntimeRepairSettings({ automaticRecovery: { workflows: [] } }).settings.automaticRecovery.workflows,
    ).toEqual([]);
  });

  it("uses the defaults when the section is not an object", () => {
    expect(resolveRuntimeRepairSettings(["nope"])).toEqual({
      settings: RUNTIME_REPAIR_DEFAULT_SETTINGS,
      problems: ["assistant.runtimeRepair must be an object; using the defaults."],
    });
  });

  it("bounds the problem list", () => {
    const markers = Array.from({ length: 30 }, () => "x");
    const { problems } = resolveRuntimeRepairSettings({ extraTransientMarkers: markers });
    expect(problems).toHaveLength(11);
    expect(problems.at(-1)).toBe("20 more problems.");
  });
});
