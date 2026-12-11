import type {
  DatabaseHealthSnapshot,
  DurableRunRecord,
  OperatorInboxGroup,
  OperatorInboxItem,
  OperatorInboxResponse,
  OperatorInboxSourceCoverage,
} from "@goatcitadel/contracts";
import type { LatestBackupTrustInspection } from "./backup-retention-service.js";
import type { DaemonStatus } from "./daemon-route-service.js";

const BACKUP_STALE_MS = 24 * 60 * 60 * 1000;
/** A daily schedule that has not published for a day and a half has missed at least one run. */
const SCHEDULED_BACKUP_STALE_MS = 36 * 60 * 60 * 1000;

/** When the schedule is on but stopped publishing while other backups kept the newest one fresh: its last backup. */
/** How the backup schedule has fallen behind: since a dated last run, or never ran though it has long been on. */
function scheduledBackupLag(
  inspection: LatestBackupTrustInspection,
  now: number,
): { since?: string; neverRan?: true } | undefined {
  if (inspection.kind === "scheduled" || inspection.scheduledBackupsEnabled !== true) return undefined;
  const last = inspection.latestScheduledCreatedAt;
  if (last) {
    const lastMs = Date.parse(last);
    return Number.isFinite(lastMs) && now - lastMs > SCHEDULED_BACKUP_STALE_MS ? { since: last } : undefined;
  }
  const changedMs = inspection.scheduleChangedAt ? Date.parse(inspection.scheduleChangedAt) : Number.NaN;
  return Number.isFinite(changedMs) && now - changedMs > SCHEDULED_BACKUP_STALE_MS ? { neverRan: true } : undefined;
}
const GROUPS: readonly OperatorInboxGroup[] = ["needs_decision", "proposals", "needs_attention", "updates"];

export function label(value: string): string {
  return value.replaceAll("_", " ").replaceAll("-", " ");
}

/** A decision with no expiry, an expiry after `generatedAt`, or one that cannot be read is still open. */
function isStillOpen(item: OperatorInboxItem, generatedAt: string): boolean {
  if (!item.expiresAt) return true;
  const expires = Date.parse(item.expiresAt);
  const generated = Date.parse(generatedAt);
  return Number.isNaN(expires) || Number.isNaN(generated) || expires > generated;
}

export function bounded(value: string, limit = 240): string {
  const clean = value.trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/** Durable metadata is not a workspace column. Missing or contradictory scope is omitted. */
export function runWorkspaceId(run: DurableRunRecord): string | null {
  const payload = typeof run.payload.workspaceId === "string" ? run.payload.workspaceId.trim() : null;
  const metadata = typeof run.metadata?.workspaceId === "string" ? run.metadata.workspaceId.trim() : null;
  if (payload && metadata && payload !== metadata) return null;
  return payload || metadata || null;
}

export function runString(run: DurableRunRecord, key: string): string | null {
  const value = run.payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function watcherString(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function projectInboxRuntimeHealth(
  workspaceId: string,
  database: DatabaseHealthSnapshot,
  daemon: DaemonStatus,
  observedAt: string,
) {
  const items: OperatorInboxItem[] = [];
  if (!database.reachable || database.issues.length)
    items.push({
      id: "runtime_health:database",
      kind: "runtime_health",
      group: "needs_attention",
      title: "Database health needs review",
      summary: !database.reachable
        ? "The installation-wide database health check could not reach the configured store."
        : `${database.issues.length} installation-wide database ${database.issues.length === 1 ? "issue needs" : "issues need"} review.`,
      createdAt: observedAt,
      source: { workspaceId },
      href: "/system/health",
    });
  const diagnostics = daemon.diagnostics.filter((item) => item.severity === "warn" || item.severity === "critical");
  if (!daemon.running || diagnostics.length)
    items.push({
      id: "runtime_health:daemon",
      kind: "runtime_health",
      group: "needs_attention",
      title: "Runtime diagnostics need review",
      summary: !daemon.running
        ? "The installation-wide runtime service reports stopped."
        : `${diagnostics.length} installation-wide runtime ${diagnostics.length === 1 ? "diagnostic needs" : "diagnostics need"} review.`,
      createdAt: observedAt,
      source: { workspaceId },
      href: "/system/health",
    });
  return {
    items,
    state: "limited" as const,
    detail:
      "Database and Gateway runtime diagnostics were checked. Model, channel, integration, desktop, and remote-worker checks remain in System.",
  };
}

export function projectInboxBackupTrust(
  workspaceId: string,
  inspection: LatestBackupTrustInspection | undefined,
  cached: boolean,
  now: number,
) {
  // A brand-new installation has nothing to verify yet. That is "not set up", not a problem,
  // so it is disclosed as scope rather than raised as attention on minute one.
  if (!inspection)
    return {
      items: [],
      state: "not_enabled" as const,
      detail: "No backup has been published yet, so there is no backup proof to verify.",
      backupTrust: { state: "none" as const, observedAt: new Date(now).toISOString() },
    };
  const observedAt = inspection.observedAt ?? new Date(now).toISOString();
  const age = inspection.createdAt ? Date.parse(inspection.createdAt) : NaN;
  const verified = inspection.verified === true && inspection.contractVerified === true;
  const lag = verified ? scheduledBackupLag(inspection, now) : undefined;
  const scheduledStaleSince = lag?.since;
  const stale = !Number.isFinite(age) || now - age > BACKUP_STALE_MS || lag !== undefined;
  const summary = !verified
    ? "The latest installation-wide backup failed exact-byte or restore-contract verification."
    : lag
      ? `Scheduled backups haven't run ${scheduledStaleSince ? `since ${scheduledStaleSince.slice(0, 10)}` : "yet"}. The newest backup was ${
          inspection.kind === "pre_upgrade" ? "made before an upgrade" : "made by hand"
        }.`
      : stale
        ? "The latest verified installation-wide backup is older than 24 hours or has no valid creation time."
        : null;
  return {
    items: summary
      ? [
          {
            id: !verified ? "backup_trust:failed" : lag ? "backup_trust:schedule_stale" : "backup_trust:stale",
            kind: "backup_trust",
            group: "needs_attention",
            title: !verified
              ? "Backup verification needs review"
              : lag
                ? "Scheduled backups stopped"
                : "Backup proof is stale",
            summary,
            createdAt: observedAt,
            source: { workspaceId },
            href: "/system/health",
          } satisfies OperatorInboxItem,
        ]
      : [],
    state: cached ? ("limited" as const) : ("current" as const),
    backupTrust: {
      state:
        !inspection.backupId || !inspection.createdAt
          ? ("unknown" as const)
          : !verified
            ? ("failed" as const)
            : stale
              ? ("stale" as const)
              : ("verified" as const),
      ...(inspection.backupId ? { backupId: inspection.backupId } : {}),
      ...(inspection.createdAt ? { createdAt: inspection.createdAt } : {}),
      ...(scheduledStaleSince ? { scheduledStaleSince, newestBackupKind: inspection.kind } : {}),
      ...(lag?.neverRan ? { scheduledNeverRan: true, newestBackupKind: inspection.kind } : {}),
      observedAt,
    },
    detail: cached
      ? "Backup verification is reused until the backup changes, and re-checked at least hourly, to avoid copying the backup on every Inbox poll."
      : undefined,
  };
}

export function buildInboxProjection(
  workspaceId: string,
  items: OperatorInboxItem[],
  coverage: OperatorInboxSourceCoverage[],
  generatedAt: string,
): OperatorInboxResponse {
  const order = new Map(GROUPS.map((group, index) => [group, index]));
  const sortedItems = [...items].sort(
    (a, b) =>
      (order.get(a.group) ?? 9) - (order.get(b.group) ?? 9) ||
      (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt) ||
      a.id.localeCompare(b.id),
  );
  const affectedGroups: Record<string, readonly OperatorInboxGroup[]> = {
    approvals: ["needs_decision"],
    change_plans: ["needs_decision", "needs_attention"],
    memory_proposals: ["proposals"],
    document_proposals: ["proposals"],
    capability_proposals: ["proposals"],
    improvement_proposals: ["proposals"],
    durable_runs: ["needs_attention", "updates"],
    dead_letters: ["needs_attention"],
    user_input: ["needs_decision"],
    runtime_health: ["needs_attention"],
    backup_trust: ["needs_attention"],
    background_updates: ["updates"],
    completed_background_runs: ["updates"],
  };
  const counts = Object.fromEntries(
    GROUPS.map((group) => [
      group,
      {
        known: items.filter(
          (item) => item.group === group && (group !== "needs_decision" || isStillOpen(item, generatedAt)),
        ).length,
        complete: coverage.every(
          (source) =>
            source.state === "current" ||
            source.state === "not_enabled" ||
            !affectedGroups[source.source]?.includes(group),
        ),
      },
    ]),
  ) as OperatorInboxResponse["counts"];
  return { authority: "derived_projection", workspaceId, generatedAt, items: sortedItems, coverage, counts };
}
