import { describe, expect, it } from "vitest";
import { improvementReminderAt } from "./improvement.js";

const now = Date.parse("2026-12-26T12:00:00.000Z");
const later = "2027-01-02T12:00:00.000Z";

describe("when a suggestion someone put off comes back", () => {
  it("is the date they chose, while the suggestion is still open", () => {
    for (const status of ["proposed", "evaluating", "ready_for_approval", "approval_pending"] as const)
      expect(improvementReminderAt({ status, suppressionUntil: later }, now)).toBe(later);
  });

  it("is over once the date has come, or when no date was chosen", () => {
    expect(improvementReminderAt({ status: "ready_for_approval", suppressionUntil: later }, Date.parse(later))).toBe(
      undefined,
    );
    expect(improvementReminderAt({ status: "ready_for_approval" }, now)).toBeUndefined();
    expect(improvementReminderAt({ status: "ready_for_approval", suppressionUntil: "soon" }, now)).toBeUndefined();
  });

  it("doesn't exist for a decided suggestion: that date only holds back a new one like it", () => {
    for (const status of ["approved", "rejected", "superseded"] as const)
      expect(improvementReminderAt({ status, suppressionUntil: later }, now)).toBeUndefined();
  });
});
