import { expect, it } from "vitest";
import { buildScheduleExpression, scheduleCadence, scheduleTiming, scheduleTimezoneSummary } from "./schedule-cadence";
it("labels every schedule with the zone the Gateway actually uses", () => {
  expect(scheduleCadence("0 0 * * * UTC")).toBe("Every day at 00:00, UTC");
  expect(scheduleCadence("0 9 * * * America/Los_Angeles")).toBe("Every day at 09:00, Los Angeles time");
  // No suffix: the Gateway evaluates the expression in UTC (cron-automation-service: timeZone ?? "UTC").
  expect(scheduleCadence("0 9 * * *")).toBe("Every day at 09:00, UTC");
  expect(scheduleCadence("0 * * * *")).toBe("Every hour, UTC");
  expect(scheduleTimezoneSummary("0 0 * * * UTC")).toContain("Runs in UTC");
  expect(scheduleTimezoneSummary("0 9 * * * America/Los_Angeles")).toContain("Runs in America/Los_Angeles");
  expect(scheduleTimezoneSummary("0 0 * * *")).toBe(
    "Runs in UTC (the GoatCitadel default when the expression names no timezone).",
  );
  expect(scheduleTimezoneSummary("0 0 * * * Unrecognized/Zone")).toContain("not recognized");
  expect(scheduleCadence("0 0 * * * Unrecognized/Zone")).toBe("Custom schedule");
});

it("projects guided timing from a saved expression and keeps an explicit timezone", () => {
  expect(scheduleTiming("30 7 * * 1-5")).toEqual({ cadence: "weekdays", time: "07:30", zone: null });
  expect(scheduleTiming("0 9 * * * Europe/Paris")).toEqual({ cadence: "daily", time: "09:00", zone: "Europe/Paris" });
  expect(scheduleTiming("0 * * * *")).toEqual({ cadence: "hourly", time: null, zone: null });
  expect(scheduleTiming("*/5 * * * *")).toEqual({ cadence: "custom", time: null, zone: null });
  expect(scheduleTiming("0 25 * * *")).toEqual({ cadence: "custom", time: null, zone: null });
});

it("normalises whitespace before matching and words weekly cadences", () => {
  expect(scheduleCadence("0  9 * * *")).toBe("Every day at 09:00, UTC");
  expect(scheduleCadence(" 0 9 * * *\t")).toBe("Every day at 09:00, UTC");
  expect(scheduleCadence("0  *  * * *")).toBe("Every hour, UTC");
  expect(scheduleTiming("0  9 * * *")).toEqual({ cadence: "daily", time: "09:00", zone: null });
  expect(scheduleCadence("0 2 * * 0")).toBe("Every week on Sunday at 02:00, UTC");
  expect(scheduleCadence("30 18 * * 5 Europe/Paris")).toBe("Every week on Friday at 18:30, Paris time");
  expect(scheduleCadence("0 2 * * 7")).toBe("Custom schedule");
  // Guided presets have no weekly form, so the editor keeps a weekly expression as a custom expression.
  expect(scheduleTiming("0 2 * * 0")).toEqual({ cadence: "custom", time: null, zone: null });
});

it("builds an expression from guided timing without dropping the timezone", () => {
  expect(buildScheduleExpression("weekdays", "07:30", null)).toBe("30 7 * * 1-5");
  expect(buildScheduleExpression("daily", "09:00", "Europe/Paris")).toBe("0 9 * * * Europe/Paris");
  expect(buildScheduleExpression("hourly", null, "UTC")).toBe("0 * * * * UTC");
  expect(buildScheduleExpression("daily", null, null)).toBe("0 9 * * *");
});

it("names a place the way people say it, and leaves zones without a place as they are", () => {
  expect(scheduleCadence("15 */6 * * * America/Argentina/Buenos_Aires")).toBe(
    "Every 6 hours at :15, Buenos Aires time",
  );
  expect(scheduleCadence("0 9 * * * Etc/GMT+5")).toBe("Every day at 09:00, Etc/GMT+5");
  expect(scheduleCadence("0 9 * * * Etc/UTC")).toBe("Every day at 09:00, UTC");
  expect(scheduleCadence("0 9 * * * etc/gmt+5")).toBe("Every day at 09:00, etc/gmt+5");
  expect(scheduleCadence("* * * * * America/New_York")).toBe("Every minute, New York time");
});
