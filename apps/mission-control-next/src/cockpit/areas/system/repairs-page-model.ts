import {
  RUNTIME_REPAIR_DETECTOR_IDS,
  type RuntimeRepairAutomaticStatus,
  type RuntimeRepairDetectorId,
  type RuntimeRepairDetectorStatus,
  type RuntimeRepairFinding,
  type RuntimeRepairSweepSnapshot,
} from "@goatcitadel/contracts";
import { formatDuration, plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import type { Metric } from "../../ui/MetricList";
import { presentDesktopRestarts, type PresentedDesktopRestarts } from "./repairs-desktop-restarts-model";

/** Plain names for the sweep's checks; the detector ids stay in technical details. */
const CHECK_LABELS: Readonly<Record<RuntimeRepairDetectorId, string>> = {
  "approval.resolved-wait-not-woken": "Answered approvals whose run didn't continue",
  "approval.wait-orphaned": "Runs waiting on a missing approval",
  "approval.no-inbox": "Approvals no Inbox shows",
  "approval.expiry-lagging": "Approvals past their expiry",
  "durable.dead-letter": "Runs that stopped for good",
  "durable.reclaim-exhausted": "Runs that kept crashing",
};

/**
 * Where a finding stands. `automatic`: the next check retries it. `automatic_off`: it could be, but automatic repairs
 * are off. `repaired` and `manual` follow an automatic decision. A `cleared` finding needs no action.
 */
export type RepairBadgeKind = "automatic" | "automatic_off" | "repaired" | "cleared" | "manual" | "proposed" | "report";

export const REPAIR_BADGES: Readonly<Record<RepairBadgeKind, StatusPresentation>> = {
  automatic: { label: "Will be retried automatically", tone: "neutral" },
  automatic_off: { label: "Can be retried automatically", tone: "neutral" },
  repaired: { label: "Fixed automatically", tone: "done" },
  cleared: { label: "Cleared", tone: "neutral" },
  manual: { label: "Needs you", tone: "waiting" },
  proposed: { label: "Needs your decision", tone: "waiting" },
  report: { label: "Needs you", tone: "waiting" },
};

export interface PresentedRepairFinding {
  findingId: string;
  summary: string;
  badgeKind: RepairBadgeKind;
  badge: StatusPresentation;
  /** One short, plain line of facts, or an empty string. */
  detail: string;
  /** What the automatic repair did, or why it didn't run; empty when there was no decision. */
  repairNote: string;
  /** True when an automatic repair fixed it. */
  repaired: boolean;
  firstSeenAt: string;
  link: { href: string; label: string } | null;
  /** Raw ids and recorded text, shown only inside TechnicalDetails. */
  technical: Array<[string, string]>;
}

export interface PresentedRepairCheck {
  label: string;
  note: string;
  failed: boolean;
  complete: boolean;
}

export interface PresentedAutomaticRepairs {
  on: boolean;
  /** One plain sentence on what automatic repairs do now. */
  note: string;
}

export interface RepairsPage {
  state: "first_check_pending" | "all_clear" | "findings";
  intro: string;
  metrics: Metric[];
  automatic: PresentedAutomaticRepairs;
  /** Problems in the config file's repair settings; defaults are in use for each. */
  settingsProblems: string[];
  open: PresentedRepairFinding[];
  cleared: PresentedRepairFinding[];
  checks: PresentedRepairCheck[];
  /** The Windows app's restarts; null hides the section. Shown in every state, even before the first check. */
  desktopRestarts: PresentedDesktopRestarts | null;
  lastTickAt?: string;
}

const minutes = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value * 60_000 : null);

function factLine(item: RuntimeRepairFinding): string {
  const facts = item.facts;
  switch (item.detectorId) {
    case "approval.resolved-wait-not-woken": {
      const ms = minutes(facts.minutesSinceResolved);
      return ms === null ? "" : `Answered ${formatDuration(ms)} ago`;
    }
    case "approval.wait-orphaned":
    case "approval.no-inbox": {
      const ms = minutes(facts.minutesWaiting ?? facts.minutesPending);
      return ms === null ? "" : `Waiting ${formatDuration(ms)}`;
    }
    case "approval.expiry-lagging": {
      const ms = minutes(facts.minutesPastExpiry);
      return ms === null ? "" : `${formatDuration(ms)} past its expiry`;
    }
    case "durable.dead-letter":
      return facts.transient === true ? "Stopped after a temporary failure" : "";
    case "durable.reclaim-exhausted":
      return typeof facts.restarts === "number" ? `Restarted ${plural(facts.restarts, "time")}` : "";
  }
}

/** Badges that leave the next step to the operator. */
const NEEDS_OPERATOR: readonly RepairBadgeKind[] = ["manual", "proposed", "automatic_off"];

/** A cleared finding needs nothing more, whatever its tier said while it was open. */
const needsOperator = (item: RuntimeRepairFinding, badgeKind: RepairBadgeKind) =>
  item.state !== "cleared" && NEEDS_OPERATOR.includes(badgeKind);

function linkFor(item: RuntimeRepairFinding, badgeKind: RepairBadgeKind): PresentedRepairFinding["link"] {
  const approvalFirst = item.detectorId === "approval.no-inbox" || item.detectorId === "approval.expiry-lagging";
  const { runId, approvalId, deadLetterId } = item.subject;
  const inboxWorkspaceId = item.facts.inboxWorkspaceId;
  // The Inbox already offers "Recover run" for a stopped run in its workspace: send the operator straight to it.
  if (
    item.detectorId === "durable.dead-letter" &&
    deadLetterId &&
    typeof inboxWorkspaceId === "string" &&
    inboxWorkspaceId &&
    needsOperator(item, badgeKind)
  ) {
    const query = new URLSearchParams({ item: `dead_letter:${deadLetterId}`, workspaceId: inboxWorkspaceId });
    return { href: `/inbox?${query}`, label: "Recover in Inbox" };
  }
  if (approvalFirst && approvalId) {
    return { href: `/inbox?approvalId=${encodeURIComponent(approvalId)}`, label: "Review approval" };
  }
  if (runId) return { href: `/work/runs/${encodeURIComponent(runId)}`, label: "Open run" };
  if (approvalId) return { href: `/inbox?approvalId=${encodeURIComponent(approvalId)}`, label: "Review approval" };
  return null;
}

const TECHNICAL_SUBJECT_LABELS: ReadonlyArray<[keyof RuntimeRepairFinding["subject"], string]> = [
  ["runId", "Run"],
  ["approvalId", "Approval"],
  ["deadLetterId", "Dead letter"],
  ["sessionId", "Session"],
  ["workspaceId", "Workspace"],
];

function badgeKindFor(item: RuntimeRepairFinding, automaticOn: boolean): RepairBadgeKind {
  if (item.state === "repaired" || (item.state === "cleared" && item.repair?.outcome === "succeeded"))
    return "repaired";
  if (item.state === "cleared") return "cleared";
  if (item.state === "manual_required") return "manual";
  if (item.proposedTier === "automatic") return automaticOn ? "automatic" : "automatic_off";
  return item.proposedTier;
}

export function presentRepairFinding(item: RuntimeRepairFinding, automaticOn = false): PresentedRepairFinding {
  const badgeKind = badgeKindFor(item, automaticOn);
  // `inboxListed: false` covers a run that is gone, names no workspace, or names two that disagree, so say only that.
  const unlisted =
    item.detectorId === "durable.dead-letter" && item.facts.inboxListed === false && needsOperator(item, badgeKind)
      ? "no Inbox lists this stopped run"
      : "";
  const detail = [factLine(item), unlisted, item.seenCount > 1 ? `seen ${plural(item.seenCount, "time")}` : ""]
    .filter(Boolean)
    .join(" · ");
  const technical: Array<[string, string]> = [["Check", item.detectorId]];
  for (const [key, label] of TECHNICAL_SUBJECT_LABELS) {
    const value = item.subject[key];
    if (value) technical.push([label, value]);
  }
  if (typeof item.facts.reason === "string" && item.facts.reason)
    technical.push(["Recorded reason", item.facts.reason]);
  if (item.repair) technical.push(["Repair", item.repair.recipeId], ["Repair result", item.repair.outcome]);
  if (typeof item.facts.inboxWorkspaceId === "string") technical.push(["Inbox workspace", item.facts.inboxWorkspaceId]);
  return {
    findingId: item.findingId,
    summary: item.summary,
    badgeKind,
    badge: REPAIR_BADGES[badgeKind],
    detail: detail ? detail[0]!.toUpperCase() + detail.slice(1) : "",
    repairNote: item.repair?.detail ?? "",
    repaired: badgeKind === "repaired",
    firstSeenAt: item.firstSeenAt,
    link: linkFor(item, badgeKind),
    technical,
  };
}

export function presentRepairCheck(status: RuntimeRepairDetectorStatus): PresentedRepairCheck {
  const label = CHECK_LABELS[status.detectorId] ?? "Check";
  if (status.lastError) return { label, note: "Couldn't check this time", failed: true, complete: false };
  if (!status.lastRunAt) return { label, note: "Not checked yet", failed: false, complete: false };
  if (status.truncated) return { label, note: "Only the newest ones were checked", failed: false, complete: false };
  return { label, note: "Checked", failed: false, complete: true };
}

/** Plain words for whether automatic repairs run. An older GoatCitadel sends no status: it only watches. */
export function presentAutomaticRepairs(status: RuntimeRepairAutomaticStatus | undefined): PresentedAutomaticRepairs {
  if (!status) return { on: false, note: "This version of GoatCitadel only watches: it doesn't repair anything." };
  if (status.enabled) {
    const perRun = status.maxPerRun === 1 ? "once" : `up to ${plural(status.maxPerRun, "time")}`;
    return {
      on: true,
      note: `On. A run that stopped after a temporary failure is retried ${perRun}, at most ${plural(status.maxPerHour, "repair")} an hour.`,
    };
  }
  switch (status.blockedBy) {
    case "remote_hardened":
      return { on: false, note: "Off: this installation uses the hardened remote profile, which only watches." };
    case "hourly_cap":
      return {
        on: false,
        note: `Paused. ${plural(status.attemptsLastHour, "repair attempt")} started in the last hour. The hourly limit is ${status.maxPerHour}.`,
      };
    case "history_unknown":
      return {
        on: false,
        note: "Paused for up to an hour after a restart, because GoatCitadel couldn't read back how many repairs ran in the last hour.",
      };
    default:
      return { on: false, note: "Off. GoatCitadel only watches and lists what looks stuck." };
  }
}

export function buildRepairsPage(snapshot: RuntimeRepairSweepSnapshot): RepairsPage {
  const automaticOn = snapshot.automatic?.enabled === true;
  const statuses = new Map(snapshot.detectors.map((status) => [status.detectorId, status]));
  const checks = RUNTIME_REPAIR_DETECTOR_IDS.map((detectorId) =>
    presentRepairCheck(statuses.get(detectorId) ?? { detectorId, truncated: false }),
  );
  const open = snapshot.open.map((item) => presentRepairFinding(item, automaticOn));
  const cleared = snapshot.recentlyCleared.map((item) => presentRepairFinding(item, automaticOn));
  const coverageIncomplete = checks.some((check) => !check.complete);
  const fixed = [...open, ...cleared].filter((item) => item.repaired).length;
  const base = {
    open,
    cleared,
    checks,
    lastTickAt: snapshot.lastTickAt,
    automatic: presentAutomaticRepairs(snapshot.automatic),
    settingsProblems: snapshot.settingsProblems ?? [],
    desktopRestarts: presentDesktopRestarts(snapshot.desktopRestarts),
  };
  const metrics: Metric[] = [
    { term: "Open", value: open.length.toLocaleString() },
    { term: "Cleared recently", value: cleared.length.toLocaleString() },
    { term: "Fixed automatically (shown here)", value: fixed.toLocaleString() },
  ];
  if (!snapshot.ready) return { ...base, state: "first_check_pending", intro: "", metrics };
  if (!open.length && !coverageIncomplete) return { ...base, state: "all_clear", intro: "", metrics };
  const coverageNote = coverageIncomplete ? "Some checks are incomplete. See Checks for details." : "";
  // A repaired finding stays open until the next check confirms it is gone; it is not stuck.
  const stuck = open.filter((item) => !item.repaired).length;
  const justFixed = open.length - stuck;
  const fixedNote = justFixed
    ? `${plural(justFixed, "thing")} ${justFixed === 1 ? "was" : "were"} fixed automatically. GoatCitadel clears each repair once a check confirms the problem is gone.`
    : "";
  const intro = stuck
    ? [
        `${plural(stuck, "thing")} look${stuck === 1 ? "s" : ""} stuck as of the last check.`,
        fixedNote,
        coverageNote || "GoatCitadel checks every 5 minutes.",
      ]
        .filter(Boolean)
        .join(" ")
    : [coverageIncomplete ? coverageNote : "Nothing looks stuck.", fixedNote].filter(Boolean).join(" ");
  return { ...base, state: "findings", intro, metrics };
}
