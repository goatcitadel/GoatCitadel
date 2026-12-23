import type { HealthSummaryResponse } from "@goatcitadel/mission-control-shared/api/types";
import type { StatusTone } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { describeRuntimeService } from "@goatcitadel/mission-control-shared/content/runtime-service";
import { formatDate, plural } from "@goatcitadel/mission-control-shared/content/format";
import type { BackupTrustState } from "./backup-trust";

/** The server's own details live on Diagnostics, backup records beside Health, and worker records on Workers. */
export const SERVER_INSPECT_PATH = "/system/diagnostics#runtime-server";
export const BACKUP_INSPECT_PATH = "/system#ops-runtime-backups";
export const WORKERS_INSPECT_PATH = "/system/runtime/workers";

export interface HealthCheck {
  id:
    | "gateway"
    | "database"
    | "service"
    | "backups"
    | "models"
    | "default_model"
    | "channels"
    | "integrations"
    | "updates"
    | "remote_workers"
    | "skill_cleanup";
  title: string;
  detail: string;
  status: { label: string; tone: StatusTone };
  inspectPath: string;
  /** The earlier result, shown on its own line after the current state when a source could not refresh. */
  lastKnown?: string;
  /** Something the operator has not set up. It is shown, but never counted as missing proof. */
  notSetUp?: boolean;
}

/**
 * The newest backup can be fresh and verified while the daily schedule has stopped, because an upgrade or a person
 * made a backup since. The Gateway reports when the schedule last published; this names it on the Backups check.
 */
export function withScheduledBackupDetail(
  checks: readonly HealthCheck[],
  schedule: ScheduledBackupStaleness | undefined,
): HealthCheck[] {
  if (!schedule) return [...checks];
  return checks.map((check) => (check.id === "backups" ? scheduledBackupCheck(check, schedule) : check));
}

type BackupKind = "scheduled" | "pre_upgrade" | "manual";
/** `since` is absent when the schedule has long been on but never made a backup: there is no date to name. */
export interface ScheduledBackupStaleness {
  since?: string;
  newestBackupKind?: BackupKind;
}

/** The text names only what the Gateway reported: when the schedule last published, and what made the newest backup. */
function scheduledBackupCheck(check: HealthCheck, schedule: ScheduledBackupStaleness): HealthCheck {
  if (check.status.label !== "Verified" && check.status.label !== "Stale") return check;
  const newest =
    schedule.newestBackupKind === "manual"
      ? " The newest backup was made by hand."
      : schedule.newestBackupKind === "pre_upgrade"
        ? " The newest backup was made before an upgrade."
        : "";
  return {
    ...check,
    status: { label: "Needs attention", tone: "waiting" },
    detail: `Scheduled backups haven't run ${schedule.since ? `since ${formatDate(schedule.since)}` : "yet"}.${newest}`,
  };
}

export function backupHealthCheck(
  trust: BackupTrustState | undefined,
  hasRecord: boolean,
  schedule?: ScheduledBackupStaleness,
): HealthCheck {
  const check = backupTrustCheck(trust, hasRecord);
  return schedule ? scheduledBackupCheck(check, schedule) : check;
}

function backupTrustCheck(trust: BackupTrustState | undefined, hasRecord: boolean): HealthCheck {
  const base = { id: "backups", title: "Backups", inspectPath: BACKUP_INSPECT_PATH } as const;
  // Manifest existence and exact-record verification are independent observations.
  if (hasRecord && trust === "none") trust = "unknown";
  switch (trust) {
    case "verified":
      return {
        ...base,
        status: { label: "Verified", tone: "done" },
        detail:
          "The latest backup passed exact-byte and restore-contract verification. A full restore is not proven here.",
      };
    case "stale":
      return {
        ...base,
        status: { label: "Stale", tone: "waiting" },
        detail: "The latest verified backup is more than a day old or has no valid creation time.",
      };
    case "failed":
      return {
        ...base,
        status: { label: "Verification failed", tone: "failed" },
        detail: "The latest backup failed exact-byte or restore-contract verification.",
      };
    case "none":
      return {
        ...base,
        notSetUp: true,
        status: { label: "No backup yet", tone: "neutral" },
        detail:
          "No backup has been published yet. Back up now creates a host-wide backup. Scheduling and offline restore remain separate operator workflows.",
      };
    default:
      return hasRecord
        ? {
            ...base,
            status: { label: "Not verified yet", tone: "neutral" },
            detail: "A backup record exists, but its verification has not been read yet.",
          }
        : {
            ...base,
            notSetUp: true,
            status: { label: "No backup yet", tone: "neutral" },
            detail: "No backup record was returned by the health summary.",
          };
  }
}

export { describeRuntimeService };

export function deriveHealthChecks(
  health: HealthSummaryResponse,
  backupTrust?: BackupTrustState,
  host?: { desktopApp: boolean },
): HealthCheck[] {
  const database = health.database;
  const service = describeRuntimeService(health.daemonStatus, host);

  return [
    {
      id: "gateway",
      title: "GoatCitadel server",
      detail: "The health summary is responding.",
      status: { label: "Responding", tone: "done" },
      inspectPath: SERVER_INSPECT_PATH,
    },
    {
      id: "database",
      title: "Database",
      detail: !database
        ? "This health summary did not include a database check."
        : !database.reachable
          ? "The database health check could not reach the configured store."
          : database.issues.length
            ? `${database.issues.length} database ${database.issues.length === 1 ? "issue needs" : "issues need"} review.`
            : "The configured store is reachable with no reported issues.",
      status: !database
        ? { label: "Unknown", tone: "neutral" }
        : !database.reachable
          ? { label: "Unreachable", tone: "failed" }
          : database.issues.length
            ? { label: "Needs review", tone: "waiting" }
            : { label: "Reachable", tone: "done" },
      inspectPath: SERVER_INSPECT_PATH,
    },
    {
      id: "service",
      title: "Runtime service",
      detail: service.detail,
      // A service that cannot be read here is unconfirmed, not "not set up": it needs attention.
      status: { label: service.label, tone: service.label === "Unavailable" ? "waiting" : service.tone },
      inspectPath: SERVER_INSPECT_PATH,
    },
    backupHealthCheck(backupTrust, Boolean(health.backups.latest)),
    ...skillCleanupChecks(health.skillRemovalCleanup),
  ];
}

/**
 * One check while applied skill removals still leave their moved-aside folders in the skills folder; none when none
 * are left or the count couldn't be read. The cleanup failures are in the Journey timeline.
 */
function skillCleanupChecks(cleanup: HealthSummaryResponse["skillRemovalCleanup"]): HealthCheck[] {
  const count = cleanup?.leftFolders ?? 0;
  if (count < 1) return [];
  return [
    {
      id: "skill_cleanup",
      title: "Removed skill cleanup",
      status: { label: "Needs a look", tone: "waiting" },
      detail:
        count === 1
          ? "A removed skill's folder is still in GoatCitadel's skills folder because deleting it failed. The skill itself is already removed, and GoatCitadel keeps trying to delete the folder. The failure is in the Journey timeline of the workspace the skill was removed from, which may not be this one."
          : `The folders of ${plural(count, "removed skill")} are still in GoatCitadel's skills folder because deleting them failed. The skills themselves are already removed, and GoatCitadel keeps trying to delete the folders. The failures are in the Journey timeline of the workspaces the skills were removed from, which may not be this one.`,
      inspectPath: "/library/journey",
    },
  ];
}

export function summarizeHealthChecks(checks: readonly HealthCheck[]): { label: string; tone: StatusTone } {
  const problems = checks.filter((check) => check.status.tone === "failed" || check.status.tone === "waiting");
  if (problems.length)
    return {
      label: `${problems.length} ${problems.length === 1 ? "system check needs" : "system checks need"} review`,
      tone: problems.some((check) => check.status.tone === "failed") ? "failed" : "waiting",
    };
  if (!checks.length || checks.some((check) => check.status.tone === "neutral" && !check.notSetUp)) {
    return { label: "Some system checks could not be confirmed", tone: "neutral" };
  }
  return { label: "Reported system checks clear", tone: "done" };
}

/** Unknown evidence remains distinct from actionable owner-reported problems. */
export function healthOverviewState(checks: readonly HealthCheck[]) {
  const problems = checks.filter((check) => check.status.tone === "failed" || check.status.tone === "waiting");
  const unknown = checks.filter((check) => check.status.tone === "neutral" && !check.notSetUp);
  const kind = problems.length ? "problems" : unknown.length || !checks.length ? "incomplete" : "clear";
  const lead = problems.length
    ? `${problems.length} ${problems.length === 1 ? "check needs" : "checks need"} attention`
    : checks.some((check) => check.status.tone !== "neutral")
      ? "All reachable checks report no problems"
      : "No health checks could be confirmed";
  return {
    kind,
    problems,
    unknown,
    /** One status line for the page: the problems or the all-clear, then how many checks could not be confirmed. */
    heading: unknown.length ? `${lead} · ${unknown.length} unverified` : lead,
  };
}
