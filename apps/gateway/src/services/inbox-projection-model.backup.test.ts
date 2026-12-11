import { describe, expect, it } from "vitest";
import { projectInboxBackupTrust } from "./inbox-projection-model.js";

const now = Date.parse("2026-12-11T18:00:00.000Z");
const upgradeBackup = {
  observedAt: "2026-12-11T17:59:00.000Z",
  backupId: "pre-upgrade-0.9.12",
  createdAt: "2026-12-10T22:00:00.000Z",
  verified: true,
  contractVerified: true,
  issueCodes: [],
  kind: "pre_upgrade" as const,
  latestScheduledCreatedAt: "2026-12-01T10:30:00.000Z",
  scheduledBackupsEnabled: true,
};

describe("projectInboxBackupTrust scheduled backups", () => {
  it("flags scheduled backups that stopped even when an upgrade backup is newer", () => {
    const result = projectInboxBackupTrust("default", upgradeBackup, false, now);
    expect(result.backupTrust).toMatchObject({ state: "stale", scheduledStaleSince: "2026-12-01T10:30:00.000Z" });
    expect(result.items).toMatchObject([{ id: "backup_trust:schedule_stale", group: "needs_attention" }]);
  });

  it("stays verified when the schedule is switched off", () => {
    const result = projectInboxBackupTrust("default", { ...upgradeBackup, scheduledBackupsEnabled: false }, false, now);
    expect(result.backupTrust.state).toBe("verified");
    expect(result.items).toEqual([]);
  });

  it("stays verified when the last scheduled backup is recent", () => {
    const result = projectInboxBackupTrust(
      "default",
      { ...upgradeBackup, latestScheduledCreatedAt: "2026-12-11T10:30:00.000Z" },
      false,
      now,
    );
    expect(result.backupTrust.state).toBe("verified");
  });

  it("flags a schedule that has been on for days without ever making a backup, with no invented date", () => {
    const { latestScheduledCreatedAt: _none, ...neverRan } = upgradeBackup;
    const result = projectInboxBackupTrust(
      "default",
      { ...neverRan, scheduleChangedAt: "2026-12-01T00:00:00.000Z" },
      false,
      now,
    );
    expect(result.backupTrust).toMatchObject({ state: "stale", scheduledNeverRan: true });
    expect(result.backupTrust.scheduledStaleSince).toBeUndefined();
    expect(result.items).toMatchObject([{ id: "backup_trust:schedule_stale", title: "Scheduled backups stopped" }]);
    expect(result.items[0]?.summary).toBe(
      "Scheduled backups haven't run yet. The newest backup was made before an upgrade.",
    );
  });

  it("stays quiet on a new schedule that has not reached its first run", () => {
    const { latestScheduledCreatedAt: _none, ...neverRan } = upgradeBackup;
    const result = projectInboxBackupTrust(
      "default",
      { ...neverRan, scheduleChangedAt: "2026-12-11T12:00:00.000Z" },
      false,
      now,
    );
    expect(result.backupTrust.state).toBe("verified");
    expect(result.items).toEqual([]);
  });
});
