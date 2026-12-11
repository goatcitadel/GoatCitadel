import { describe, expect, it } from "vitest";
import type { OperatorInboxResponse } from "@goatcitadel/contracts";
import type { HealthSummaryResponse } from "@goatcitadel/mission-control-shared/api/types";
import { backupTrustFromInbox } from "./backup-trust";
import {
  BACKUP_INSPECT_PATH,
  RUNTIME_INSPECT_PATH,
  backupHealthCheck,
  deriveHealthChecks,
  describeRuntimeService,
  summarizeHealthChecks,
  withScheduledBackupDetail,
} from "./health-overview";

const healthy: HealthSummaryResponse = {
  generatedAt: "2026-09-28T12:00:00Z",
  database: { driver: "postgres", configured: true, reachable: true, issues: [] },
  systemVitals: {
    hostname: "host",
    platform: "win32",
    release: "11",
    uptimeSeconds: 10,
    loadAverage: [],
    cpuCount: 8,
    memoryTotalBytes: 100,
    memoryFreeBytes: 50,
    memoryUsedBytes: 50,
    processRssBytes: 10,
    processHeapUsedBytes: 5,
  },
  daemonStatus: {
    running: true,
    pid: 1,
    uptimeSeconds: 10,
    host: "host",
    state: "running",
    supported: true,
    controllable: true,
    controlMessage: "Ready",
    diagnostics: [],
  },
  daemonLogs: { items: [] },
  costs: {
    summary: { scope: "all", from: "2026-09-27", to: "2026-09-28", items: [] },
    qmd: {
      totalRuns: 0,
      compressionPercent: 0,
      expansionPercent: 0,
      efficiencyLabel: "neutral",
    },
  },
  // The health summary lists manifests only; it never carries verification results.
  backups: { items: [], latest: { backupId: "backup", createdAt: "2026-09-28T10:00:00Z", files: [] } },
};

function inbox(
  coverageState: OperatorInboxResponse["coverage"][number]["state"],
  itemId?: string,
): OperatorInboxResponse {
  return {
    authority: "derived_projection",
    workspaceId: "default",
    generatedAt: "2026-09-28T12:00:00Z",
    coverage: [
      {
        source: "backup_trust",
        state: coverageState,
        backupTrust: {
          state: itemId === "backup_trust:stale" ? "stale" : itemId === "backup_trust:failed" ? "failed" : "verified",
          backupId: "backup",
          createdAt: "2026-09-28T10:00:00Z",
          observedAt: "2026-09-28T12:00:00Z",
        },
      },
    ],
    items: itemId
      ? [
          {
            id: itemId,
            kind: "backup_trust",
            group: "needs_attention",
            title: "t",
            summary: "s",
            createdAt: "x",
            source: { workspaceId: "default" },
            href: "/system/health",
          } as OperatorInboxResponse["items"][number],
        ]
      : [],
    counts: {} as OperatorInboxResponse["counts"],
  };
}

describe("system health checks", () => {
  it("shows only checks backed by evidence and does not claim restore proof", () => {
    const checks = deriveHealthChecks(healthy, "verified");
    expect(checks.map((item) => [item.id, item.status.label])).toEqual([
      ["gateway", "Responding"],
      ["database", "Reachable"],
      ["service", "Running"],
      ["backups", "Verified"],
    ]);
    expect(checks.find((item) => item.id === "backups")?.detail).toContain("full restore is not proven");
  });

  it("puts failed and uncertain owners in review without showing raw database issues", () => {
    const checks = deriveHealthChecks(
      {
        ...healthy,
        database: { driver: "postgres", configured: true, reachable: false, issues: ["secret/path/error"] },
        daemonStatus: { ...healthy.daemonStatus, running: false, state: "stopped" },
      },
      "failed",
    );
    expect(checks.filter((item) => item.status.tone === "failed").map((item) => item.id)).toEqual([
      "database",
      "service",
      "backups",
    ]);
    expect(JSON.stringify(checks)).not.toContain("secret/path/error");
  });

  it("limits the sidebar claim to checks returned by the summary", () => {
    expect(summarizeHealthChecks(deriveHealthChecks(healthy, "verified"))).toEqual({
      label: "Reported system checks clear",
      tone: "done",
    });
    const unknown = deriveHealthChecks({ ...healthy, database: undefined }, "verified");
    expect(summarizeHealthChecks(unknown)).toEqual({
      label: "Some system checks could not be confirmed",
      tone: "neutral",
    });
    expect(summarizeHealthChecks(deriveHealthChecks(healthy, "stale"))).toEqual({
      label: "1 system check needs review",
      tone: "waiting",
    });
  });

  it("never warns on a brand-new install that has no backup yet", () => {
    const fresh = deriveHealthChecks({ ...healthy, backups: { items: [], latest: null } }, "none");
    expect(fresh.find((item) => item.id === "backups")).toMatchObject({
      notSetUp: true,
      status: { label: "No backup yet", tone: "neutral" },
    });
    expect(summarizeHealthChecks(fresh)).toEqual({ label: "Reported system checks clear", tone: "done" });
  });

  it("does not invent verification it has not read", () => {
    const pending = deriveHealthChecks(healthy, undefined).find((item) => item.id === "backups");
    expect(pending?.status).toEqual({ label: "Not verified yet", tone: "neutral" });
  });

  it("opens the native runtime controls and the real backup record tab", () => {
    expect(RUNTIME_INSPECT_PATH).toBe("/system/runtime");
    expect(BACKUP_INSPECT_PATH).toBe("/system/runtime#ops-runtime-backups");
    for (const check of deriveHealthChecks(healthy, "verified"))
      expect(check.inspectPath).toBe(check.id === "backups" ? BACKUP_INSPECT_PATH : RUNTIME_INSPECT_PATH);
  });

  it("reads backup verification from the Inbox projection", () => {
    expect(backupTrustFromInbox(undefined)).toBeUndefined();
    expect(backupTrustFromInbox(inbox("not_enabled"), null)).toBe("none");
    expect(backupTrustFromInbox(inbox("unavailable"))).toBe("unknown");
    expect(backupTrustFromInbox(inbox("current"), healthy.backups.latest)).toBe("verified");
    expect(backupTrustFromInbox(inbox("limited", "backup_trust:stale"), healthy.backups.latest)).toBe("stale");
    expect(backupTrustFromInbox(inbox("current", "backup_trust:failed"), healthy.backups.latest)).toBe("failed");
  });
});

import { healthOverviewState } from "./health-overview";
it("separates actionable problems, missing proof and verified available evidence", () => {
  const done = {
    id: "gateway",
    title: "GoatCitadel server",
    detail: "Responding",
    inspectPath: "/ops/runtime",
    status: { tone: "done", label: "Responding" },
  } as const;
  const unknown = { ...done, id: "database" as const, status: { tone: "neutral" as const, label: "Unknown" } };
  const failed = { ...done, id: "models" as const, status: { tone: "failed" as const, label: "Problem" } };
  expect(healthOverviewState([done])).toMatchObject({ kind: "clear", problems: [], unknown: [] });
  expect(healthOverviewState([done, unknown])).toMatchObject({ kind: "incomplete", unknown: [unknown] });
  expect(healthOverviewState([failed, unknown])).toMatchObject({
    kind: "problems",
    problems: [failed],
    unknown: [unknown],
  });
  expect(healthOverviewState([]).kind).toBe("incomplete");
});

describe("describeRuntimeService (SY-01)", () => {
  it("is the one derivation Health uses, so an unsupported host reads Unavailable everywhere", () => {
    const unsupported = { ...healthy.daemonStatus, supported: false, running: false, state: "stopped" as const };
    expect(describeRuntimeService(unsupported)).toMatchObject({ label: "Unavailable", tone: "neutral" });
    const service = deriveHealthChecks({ ...healthy, daemonStatus: unsupported }).find(
      (check) => check.id === "service",
    );
    // Unavailable needs attention (amber); "Not set up" stays neutral, and the lead never says "no problems".
    expect(service?.status).toEqual({ label: "Unavailable", tone: "waiting" });
    expect(healthOverviewState([service!]).heading).toBe("1 check needs attention");
    expect(describeRuntimeService({ ...healthy.daemonStatus, running: false }).label).toBe("Problem");
    expect(describeRuntimeService(healthy.daemonStatus).label).toBe("Running");
    expect(describeRuntimeService(undefined).label).toBe("Unknown");
  });

  it("reads a running server without service control as Running, so Health counts nothing", () => {
    const external = { ...healthy.daemonStatus, supported: false, controllable: false };
    expect(describeRuntimeService(external)).toEqual({
      label: "Running",
      tone: "done",
      detail:
        "The GoatCitadel server is running. Starting and stopping it happens outside this app, through your service manager.",
    });
    expect(describeRuntimeService(external, { desktopApp: true }).detail).toBe(
      "The GoatCitadel server is running. The desktop app started it; use Restart Runtime or Stop Runtime in its tray menu.",
    );
    const service = deriveHealthChecks({ ...healthy, daemonStatus: external }).find((check) => check.id === "service");
    expect(service?.status).toEqual({ label: "Running", tone: "done" });
    expect(healthOverviewState([service!]).heading).toBe("All reachable checks report no problems");
    const desktop = deriveHealthChecks({ ...healthy, daemonStatus: external }, undefined, { desktopApp: true }).find(
      (check) => check.id === "service",
    );
    expect(desktop?.detail).toBe(
      "The GoatCitadel server is running. The desktop app started it; use Restart Runtime or Stop Runtime in its tray menu.",
    );
    const warned = { ...external, diagnostics: [{ severity: "warn" }] } as typeof external;
    expect(describeRuntimeService(warned).label).toBe("Needs review");
    const critical = { ...external, diagnostics: [{ severity: "critical" }] } as typeof external;
    expect(describeRuntimeService(critical).label).toBe("Problem");
  });

  it("shows a warning diagnostic on a running server without service control, and counts it as needing attention", () => {
    const external = {
      ...healthy.daemonStatus,
      supported: false,
      controllable: false,
      diagnostics: [{ id: "requested_state_stopped_but_running", severity: "warn" }],
    } as typeof healthy.daemonStatus;
    expect(describeRuntimeService(external)).toMatchObject({ label: "Needs review", tone: "waiting" });
    const service = deriveHealthChecks({ ...healthy, daemonStatus: external }).find((check) => check.id === "service");
    expect(healthOverviewState([service!]).heading).toBe("1 check needs attention");
    const info = { ...external, diagnostics: [{ id: "gateway_port_inspection", severity: "info" }] } as typeof external;
    expect(describeRuntimeService(info).label).toBe("Running");
  });
});

describe("skill removal cleanup", () => {
  it("adds one check that needs a look while removed skills' folders are still in the skills folder", () => {
    const one = deriveHealthChecks({ ...healthy, skillRemovalCleanup: { leftFolders: 1 } }).find(
      (check) => check.id === "skill_cleanup",
    );
    expect(one).toEqual({
      id: "skill_cleanup",
      title: "Removed skill cleanup",
      status: { label: "Needs a look", tone: "waiting" },
      detail:
        "A removed skill's folder is still in GoatCitadel's skills folder because deleting it failed. The skill itself is already removed, and GoatCitadel keeps trying to delete the folder. The failure is in the Journey timeline of the workspace the skill was removed from, which may not be this one.",
      inspectPath: "/library/journey",
    });
    const two = deriveHealthChecks({ ...healthy, skillRemovalCleanup: { leftFolders: 2 } }).find(
      (check) => check.id === "skill_cleanup",
    );
    expect(two?.detail).toBe(
      "The folders of 2 removed skills are still in GoatCitadel's skills folder because deleting them failed. The skills themselves are already removed, and GoatCitadel keeps trying to delete the folders. The failures are in the Journey timeline of the workspaces the skills were removed from, which may not be this one.",
    );
  });

  it("adds nothing when none are left, or the count couldn't be read", () => {
    for (const health of [{ ...healthy, skillRemovalCleanup: { leftFolders: 0 } }, healthy]) {
      expect(deriveHealthChecks(health).some((check) => check.id === "skill_cleanup")).toBe(false);
    }
  });
});

describe("withScheduledBackupDetail", () => {
  it("says scheduled backups stopped instead of Verified", () => {
    const checks = [backupHealthCheck("stale", true)];
    const [check] = withScheduledBackupDetail(checks, {
      since: "2026-12-01T10:30:00.000Z",
      newestBackupKind: "pre_upgrade",
    });
    expect(check?.status.label).toBe("Needs attention");
    expect(check?.detail).toMatch(
      /^Scheduled backups haven't run since .+\. The newest backup was made before an upgrade\.$/,
    );
  });

  it("names a backup made by hand, and names nothing when it isn't known what made the newest one", () => {
    const [manual] = withScheduledBackupDetail([backupHealthCheck("verified", true)], {
      since: "2026-12-01T10:30:00.000Z",
      newestBackupKind: "manual",
    });
    expect(manual?.detail).toMatch(/The newest backup was made by hand\.$/);
    const [unknown] = withScheduledBackupDetail([backupHealthCheck("verified", true)], {
      since: "2026-12-01T10:30:00.000Z",
    });
    expect(unknown?.detail).toMatch(/^Scheduled backups haven't run since [^.]+\.$/);
  });

  it("says scheduled backups haven't run yet, with no date, when none was ever made", () => {
    const check = backupHealthCheck("verified", true, { newestBackupKind: "manual" });
    expect(check.status.label).toBe("Needs attention");
    expect(check.detail).toBe("Scheduled backups haven't run yet. The newest backup was made by hand.");
  });

  it("gives System › Runtime's backup check the same schedule warning", () => {
    const check = backupHealthCheck("stale", true, {
      since: "2026-12-01T10:30:00.000Z",
      newestBackupKind: "pre_upgrade",
    });
    expect(check.status.label).toBe("Needs attention");
    expect(check.detail).toMatch(
      /^Scheduled backups haven't run since .+\. The newest backup was made before an upgrade\.$/,
    );
    expect(check.detail).not.toContain("more than a day old");
  });

  it("leaves the backups check alone when the schedule is fine", () => {
    const checks = [backupHealthCheck("verified", true)];
    expect(withScheduledBackupDetail(checks, undefined)).toEqual(checks);
  });
});
