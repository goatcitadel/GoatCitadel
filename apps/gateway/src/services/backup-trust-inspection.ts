import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyMaterializedBackupAtPath } from "./gateway/backup-verify.js";
import { PRIVATE_BETA_BACKUP_JOB_ID } from "./gateway/cron-job-ids.js";
import { PRE_UPGRADE_BACKUP_PREFIX } from "./backup-paths.js";
import {
  assertStablePublishedBackupDirectory,
  fingerprintPublishedBackup,
  materializeBackupArchive,
} from "./backup-published-identity.js";

/** An unchanged backup is fully re-verified at least this often, to catch bit-rot that leaves metadata unchanged. */
export const BACKUP_TRUST_REVERIFY_MS = 60 * 60_000;

export type BackupKind = "scheduled" | "pre_upgrade" | "manual";

/** Scheduled backups are named `private-beta-YYYYMMDD`; upgrade backups `pre-upgrade-<version>`. */
export function backupKindOf(name: string): BackupKind {
  if (name.startsWith("private-beta-")) return "scheduled";
  if (name.startsWith(PRE_UPGRADE_BACKUP_PREFIX)) return "pre_upgrade";
  return "manual";
}

/**
 * Adds what made the newest backup, when the schedule last published, and whether the schedule is on. The schedule's
 * switch is read best-effort: backup trust never fails on it. `published` is newest first.
 */
export async function withBackupSchedule(
  inspection: LatestBackupTrustInspection,
  published: ReadonlyArray<{ name: string; mtimeMs: number }>,
  readScheduleJob: () => unknown,
): Promise<LatestBackupTrustInspection> {
  const latestScheduled = published.find((entry) => backupKindOf(entry.name) === "scheduled");
  const job = (await Promise.resolve()
    .then(readScheduleJob)
    .catch(() => undefined)) as { enabled?: unknown; updatedAt?: unknown } | undefined;
  return {
    ...inspection,
    ...(published[0] ? { kind: backupKindOf(published[0].name) } : {}),
    ...(latestScheduled ? { latestScheduledCreatedAt: new Date(latestScheduled.mtimeMs).toISOString() } : {}),
    ...(job ? { scheduledBackupsEnabled: job.enabled === true } : {}),
    ...(typeof job?.updatedAt === "string" ? { scheduleChangedAt: job.updatedAt } : {}),
  };
}

/** Secret-free trust result for the newest published backup directory. */
export interface LatestBackupTrustInspection {
  observedAt: string;
  backupId?: string;
  createdAt?: string;
  verified: boolean;
  contractVerified: boolean;
  /** What made the newest backup: the daily schedule, an upgrade, or a person. */
  kind?: BackupKind;
  /** When the newest scheduled backup was published, if any exists. */
  latestScheduledCreatedAt?: string;
  /** Whether the daily backup schedule is switched on. */
  scheduledBackupsEnabled?: boolean;
  /**
   * When the backup schedule was last edited or last recorded a run. A schedule that is on, has made no scheduled
   * backup, and has not changed or run for a day and a half is stuck; a newer one may just not have reached its time.
   */
  scheduleChangedAt?: string;
  issueCodes: string[];
  /** Internal: true when this value came from the reader's cache instead of a fresh verification. */
  cached?: boolean;
}

/** The newest published backup directory, with the identity fields `lstat` reports for it. */
export interface PublishedBackupEntry {
  name: string;
  size: number;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
}

/**
 * Verifies the newest published backup once per backup. The single cache entry is keyed by a read-free
 * stat fingerprint, concurrent callers share one inspection, rejections are never cached, and an unchanged
 * backup is still fully re-verified every `BACKUP_TRUST_REVERIFY_MS`.
 */
export class LatestBackupTrustReader {
  private cache?: { key: string; value: LatestBackupTrustInspection; verifiedAtMs: number; startedSeq: number };
  private inspectionSeq = 0;
  private readonly inflight = new Map<string, Promise<LatestBackupTrustInspection>>();

  private readonly now: () => number;

  /** `clock.now` is the injectable clock seam; it defaults to `Date.now`. */
  public constructor(
    clock: { readonly now?: () => number },
    private readonly inspectDump: (dumpPath: string) => Promise<void>,
  ) {
    this.now = clock.now ?? Date.now;
  }

  /** Reads the newest of `published` (newest first) and adds what made it and how the backup schedule stands. */
  public async readWithSchedule(
    backupDir: string,
    published: readonly [PublishedBackupEntry, ...PublishedBackupEntry[]],
    readCronJob: (jobId: string) => unknown,
  ): Promise<LatestBackupTrustInspection> {
    return withBackupSchedule(await this.read(backupDir, published[0]), published, () =>
      readCronJob(PRIVATE_BETA_BACKUP_JOB_ID),
    );
  }

  public async read(backupDir: string, latest: PublishedBackupEntry): Promise<LatestBackupTrustInspection> {
    const { name, size, dev, ino, mtimeMs, ctimeMs, birthtimeMs } = latest;
    const key = JSON.stringify([
      name,
      [dev, ino, size, mtimeMs, ctimeMs, birthtimeMs],
      await fingerprintPublishedBackup(path.join(backupDir, name)),
    ]);
    const hit = this.cache;
    // A clock stepped backwards (negative elapsed time) counts as expired rather than stretching the window.
    const elapsedMs = hit ? this.now() - hit.verifiedAtMs : -1;
    if (hit?.key === key && elapsedMs >= 0 && elapsedMs < BACKUP_TRUST_REVERIFY_MS) {
      return { ...hit.value, cached: true };
    }
    let pending = this.inflight.get(key);
    if (!pending) {
      const verifiedAtMs = this.now();
      const startedSeq = ++this.inspectionSeq;
      pending = this.verify(backupDir, latest)
        .then((value) => {
          // Ordered by start, not clock time: a slower inspection of an older backup must not replace a newer entry.
          if (startedSeq >= (this.cache?.startedSeq ?? 0)) this.cache = { key, value, verifiedAtMs, startedSeq };
          return value;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return { ...(await pending), cached: false };
  }

  private async verify(backupDir: string, latest: PublishedBackupEntry): Promise<LatestBackupTrustInspection> {
    const observedAt = new Date(this.now()).toISOString();
    const inspectionRoot = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-backup-trust-"));
    try {
      const publishedBackupPath = path.join(backupDir, latest.name);
      const selectedIdentity = await assertStablePublishedBackupDirectory(publishedBackupPath, backupDir, latest);
      const stagedBackupPath = path.join(inspectionRoot, "backup");
      await materializeBackupArchive(publishedBackupPath, stagedBackupPath);
      await assertStablePublishedBackupDirectory(publishedBackupPath, backupDir, selectedIdentity);
      const verification = await verifyMaterializedBackupAtPath(
        stagedBackupPath,
        stagedBackupPath,
        async (dumpPath) => {
          if (dumpPath) await this.inspectDump(dumpPath);
        },
      );
      return {
        observedAt,
        backupId: verification.backupId,
        createdAt: verification.manifest?.createdAt,
        verified: verification.verified,
        contractVerified: verification.contractVerified,
        issueCodes: verification.issues.slice(0, 20).map((issue) => issue.code.slice(0, 80)),
      };
    } finally {
      await fs.rm(inspectionRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
