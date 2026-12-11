import { describe, expect, it } from "vitest";
import type { CronJobRecord } from "@goatcitadel/contracts";
import { computeNextCronJobRunAt } from "./cron-automation-service.js";
import { withProjectedNextRun } from "./cron-next-run-projection.js";

function recurringJob(overrides: Partial<CronJobRecord> = {}): CronJobRecord {
  return {
    jobId: "nightly-backup",
    name: "Nightly backup",
    schedule: "30 2 * * * America/Los_Angeles",
    enabled: true,
    action: "task",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  } as CronJobRecord;
}

describe("withProjectedNextRun", () => {
  const now = new Date("2026-12-11T18:00:00.000Z");

  it("replaces a stored next run that is long past with the next real one once the job has run past it", () => {
    const job = recurringJob({ nextRunAt: "2026-12-10T10:31:00.000Z", lastRunAt: "2026-12-10T10:30:04.000Z" });
    expect(withProjectedNextRun(job, now, computeNextCronJobRunAt)).toMatchObject({
      nextRunAt: "2026-12-12T10:30:00.000Z",
      nextRunProjected: true,
    });
  });

  it("keeps a missed next run so the schedule still shows as overdue", () => {
    const job = recurringJob({ nextRunAt: "2026-12-10T10:30:00.000Z", lastRunAt: "2026-12-09T10:30:04.000Z" });
    const projected = withProjectedNextRun(job, now, computeNextCronJobRunAt);
    expect(projected.nextRunAt).toBe("2026-12-10T10:30:00.000Z");
    expect(projected.nextRunProjected).toBeUndefined();
  });

  it("keeps a stored next run that is still ahead", () => {
    const job = recurringJob({ nextRunAt: "2026-12-12T10:30:00.000Z" });
    const projected = withProjectedNextRun(job, now, computeNextCronJobRunAt);
    expect(projected.nextRunAt).toBe("2026-12-12T10:30:00.000Z");
    expect(projected.nextRunProjected).toBeUndefined();
  });
});
