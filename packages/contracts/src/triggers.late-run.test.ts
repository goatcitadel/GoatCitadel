import { describe, expect, it } from "vitest";
import { renderCronRunPrompt } from "./triggers.js";

const run = (overrides: Partial<Parameters<typeof renderCronRunPrompt>[1]> = {}) => ({
  trigger: "scheduled_due" as const,
  admissionKey: "scheduled:2026-12-10T10:30:00.000Z",
  scheduledFor: "2026-12-10T10:30:00.000Z",
  createdAt: "2026-12-11T06:00:00.000Z",
  actionSnapshot: {},
  ...overrides,
});

describe("scheduled run prompt", () => {
  it("tells the assistant when a missed run was due", () => {
    expect(renderCronRunPrompt("Write my morning brief.", run())).toBe(
      [
        "Write my morning brief.",
        "",
        "This scheduled run is late: it was due at 2026-12-10T10:30:00.000Z and started at 2026-12-11T06:00:00.000Z. If more than one run was missed, only this one runs.",
      ].join("\n"),
    );
  });

  it.each(["2026-12-10T10:35:00.000Z", "2026-12-10T10:36:00.000Z"])(
    "says so as soon as the five-minute window has closed (%s)",
    (createdAt) => {
      expect(renderCronRunPrompt("Write my morning brief.", run({ createdAt }))).toContain(
        "This scheduled run is late",
      );
    },
  );

  it.each([
    ["on time", { createdAt: "2026-12-10T10:34:59.000Z" }],
    ["started by hand", { trigger: "manual" as const, admissionKey: "manual:1" }],
    ["a one-time reminder", { admissionKey: "one-shot:2026-12-10T10:30:00.000Z" }],
    ["missing a usable time", { scheduledFor: "never" }],
  ])("leaves the prompt alone when the run is %s", (_label, overrides) => {
    expect(renderCronRunPrompt("Write my morning brief.", run(overrides))).toBe("Write my morning brief.");
  });
});
