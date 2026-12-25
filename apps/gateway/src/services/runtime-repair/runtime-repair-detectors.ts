/**
 * Runtime Repair Sweep detectors.
 *
 * Every detector is a pure function over an observation that the sweep service
 * has already read through bounded owner queries. Detectors never read storage,
 * never act, and never copy payloads: a finding carries typed subject IDs and a
 * few small, secret-free facts. Thresholds come from the validated settings
 * (runtime-repair-settings.ts). See docs/RUNTIME_REPAIR_SWEEP.md.
 */
import {
  isInstallWideApproval,
  redactSecretText,
  type ApprovalRequest,
  type DurableDeadLetterRecord,
  type DurableRunRecord,
  type RuntimeRepairDetectorId,
  type RuntimeRepairProposedTier,
  type RuntimeRepairSubject,
} from "@goatcitadel/contracts";
import { RUNTIME_REPAIR_DEFAULT_SETTINGS, type RuntimeRepairSettings } from "./runtime-repair-settings.js";

/** 2: approval waits became report-only, and thresholds come from settings. */
export const RUNTIME_REPAIR_DETECTOR_VERSION = 2;

/** Longest failure reason a finding keeps, after redaction. */
export const RUNTIME_REPAIR_REASON_CHARACTERS = 200;

export interface RuntimeRepairApprovalWait {
  run: DurableRunRecord;
  approvalId: string | undefined;
  /** `null` when the approval could not be found. */
  approval: ApprovalRequest | null;
}

export interface RuntimeRepairObservation {
  nowMs: number;
  /** Durable `approval.wait` runs and the approval each one waits on. */
  approvalWaits: RuntimeRepairApprovalWait[];
  pendingApprovals: ApprovalRequest[];
  expiredPendingApprovals: ApprovalRequest[];
  deadLetters: RuntimeRepairDeadLetter[];
  /** The most recently created durable runs, any status. */
  crashLoopedRuns: DurableRunRecord[];
}

/**
 * A dead letter plus which workspace's Inbox lists its run: `null` when no Inbox does, absent when that could not be
 * read. The workspace only adds facts: it never changes a finding's identity.
 */
export type RuntimeRepairDeadLetter = DurableDeadLetterRecord & { inboxWorkspaceId?: string | null };

export interface RuntimeRepairFindingCandidate {
  detectorId: RuntimeRepairDetectorId;
  detectorVersion: number;
  fingerprint: string;
  subject: RuntimeRepairSubject;
  summary: string;
  proposedTier: RuntimeRepairProposedTier;
  facts: Record<string, string | number | boolean>;
}

const SUBJECT_KEYS = ["runId", "approvalId", "deadLetterId", "sessionId", "workspaceId"] as const;

/** Stable identity for one problem: the detector plus the subject IDs, in a fixed order. */
export function runtimeRepairFingerprint(detectorId: RuntimeRepairDetectorId, subject: RuntimeRepairSubject): string {
  const parts = SUBJECT_KEYS.flatMap((key) => (subject[key] ? [`${key}=${subject[key]}`] : []));
  return [detectorId, ...parts].join("|");
}

const TRANSIENT_FAILURE_PATTERN =
  /\b(?:too many requests|rate[ -]?limit(?:ed)?|timed? ?out|timeout|etimedout|econnreset|econnrefused|eai_again|socket hang up|bad gateway|service unavailable|gateway timeout|overloaded|temporarily unavailable)\b/i;
const TRANSIENT_HTTP_STATUS_PATTERN =
  /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?(?:\s+status(?:\s+code)?)?|status(?:\s+code)?)(?:\s*[:=]\s*|\s+)(?:429|50[234])\b/i;

/**
 * True when a failure reason names a cause that usually clears on its own. `extraMarkers` (already lower-case) come
 * from settings and are matched as plain text, never as patterns.
 */
export function classifyTransientFailure(reason: string, extraMarkers: readonly string[] = []): boolean {
  if (TRANSIENT_FAILURE_PATTERN.test(reason) || TRANSIENT_HTTP_STATUS_PATTERN.test(reason)) return true;
  const lower = reason.toLowerCase();
  return extraMarkers.some((marker) => lower.includes(marker));
}

/** How DurableRunService begins the last error of a run it stopped after too many restarts. */
export const RECLAIM_EXHAUSTED_ERROR_PREFIX = "The run was restarted ";
const RECLAIM_EXHAUSTED_PATTERN = /^The run was restarted (\d+) times after its worker stopped/;

function candidate(
  detectorId: RuntimeRepairDetectorId,
  subject: RuntimeRepairSubject,
  summary: string,
  proposedTier: RuntimeRepairProposedTier,
  facts: Record<string, string | number | boolean>,
): RuntimeRepairFindingCandidate {
  const compactSubject = Object.fromEntries(
    SUBJECT_KEYS.flatMap((key) => (subject[key] ? [[key, subject[key]]] : [])),
  ) as RuntimeRepairSubject;
  return {
    detectorId,
    detectorVersion: RUNTIME_REPAIR_DETECTOR_VERSION,
    fingerprint: runtimeRepairFingerprint(detectorId, compactSubject),
    subject: compactSubject,
    summary,
    proposedTier,
    facts,
  };
}

function ageMs(nowMs: number, iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? nowMs - parsed : undefined;
}

const wholeMinutes = (ms: number) => Math.floor(ms / 60_000);

function boundedReason(reason: string): string {
  const redacted = redactSecretText(reason).value.replace(/\s+/g, " ").trim();
  const limit = RUNTIME_REPAIR_REASON_CHARACTERS;
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit - 1)}…`;
}

function workspaceOf(approval: ApprovalRequest | null | undefined): string | undefined {
  return approval?.linkage?.workspaceId?.trim() || undefined;
}

function detectApprovalWaits(observed: RuntimeRepairObservation, settings: RuntimeRepairSettings) {
  return observed.approvalWaits.flatMap(({ run, approvalId, approval }) => {
    if (run.status !== "waiting") return [];
    if (approval === null) {
      const runAge = ageMs(observed.nowMs, run.createdAt);
      if (runAge === undefined || runAge < settings.orphanedWaitGraceMs) return [];
      return [
        candidate(
          "approval.wait-orphaned",
          { runId: run.runId, approvalId },
          "A run is waiting on an approval that no longer exists, so it can never continue.",
          // Settling it would decide for the run's parent what a missing approval means: a person's call.
          "report",
          { minutesWaiting: wholeMinutes(runAge) },
        ),
      ];
    }
    if (approval.status === "pending") return [];
    const sinceResolved = ageMs(observed.nowMs, approval.resolvedAt ?? run.updatedAt);
    if (sinceResolved === undefined || sinceResolved < settings.resolvedWaitGraceMs) return [];
    return [
      candidate(
        "approval.resolved-wait-not-woken",
        {
          runId: run.runId,
          approvalId: approval.approvalId,
          sessionId: approval.linkage?.sessionId,
          workspaceId: workspaceOf(approval),
        },
        "An approval was answered, but the run waiting on it never continued.",
        // Only the approval owner may wake it: its wake follows ordering rules (materialization, delegation, parent
        // runs) that a direct wake from outside would skip.
        "report",
        { approvalStatus: approval.status, minutesSinceResolved: wholeMinutes(sinceResolved) },
      ),
    ];
  });
}

function detectNoInboxApprovals(observed: RuntimeRepairObservation, settings: RuntimeRepairSettings) {
  return observed.pendingApprovals.flatMap((approval) => {
    // Every Inbox lists an install-wide approval.
    if (isInstallWideApproval(approval)) return [];
    if (workspaceOf(approval) || approval.linkage?.sessionId?.trim()) return [];
    const age = ageMs(observed.nowMs, approval.createdAt);
    if (age === undefined || age < settings.noInboxGraceMs) return [];
    return [
      candidate(
        "approval.no-inbox",
        { approvalId: approval.approvalId, runId: approval.linkage?.durableRunId ?? approval.linkage?.runId },
        "An approval is waiting for you, but it belongs to no workspace or chat, so no Inbox shows it.",
        "report",
        { approvalKind: approval.kind, minutesPending: wholeMinutes(age) },
      ),
    ];
  });
}

function detectExpiryLag(observed: RuntimeRepairObservation, settings: RuntimeRepairSettings) {
  return observed.expiredPendingApprovals.flatMap((approval) => {
    if (approval.status !== "pending") return [];
    const pastExpiry = ageMs(observed.nowMs, approval.expiresAt);
    if (pastExpiry === undefined || pastExpiry < settings.expiryLagMs) return [];
    return [
      candidate(
        "approval.expiry-lagging",
        {
          approvalId: approval.approvalId,
          sessionId: approval.linkage?.sessionId,
          workspaceId: workspaceOf(approval),
        },
        "An approval is past its expiry but still pending, so the expiry check may not be running.",
        "report",
        { approvalKind: approval.kind, minutesPastExpiry: wholeMinutes(pastExpiry) },
      ),
    ];
  });
}

function detectDeadLetters(observed: RuntimeRepairObservation, settings: RuntimeRepairSettings) {
  return observed.deadLetters.flatMap((entry) => {
    if (entry.resolvedAt) return [];
    const transient = classifyTransientFailure(entry.reason, settings.extraTransientMarkers);
    const workspace = entry.inboxWorkspaceId;
    // The Inbox offers "Recover run" for a stopped run in its workspace. `null` means no Inbox lists it: the run is
    // gone, names no workspace, or names two that disagree.
    const inbox: Record<string, string | boolean> =
      workspace === undefined ? {} : workspace === null ? { inboxListed: false } : { inboxWorkspaceId: workspace };
    return [
      candidate(
        "durable.dead-letter",
        { deadLetterId: entry.deadLetterId, runId: entry.runId },
        transient
          ? "A run stopped for good after a temporary failure. Retrying it once would likely work."
          : "A run stopped for good and needs a decision before it is retried.",
        transient ? "automatic" : "proposed",
        { transient, reason: boundedReason(entry.reason), ...inbox },
      ),
    ];
  });
}

function detectReclaimExhausted(observed: RuntimeRepairObservation): RuntimeRepairFindingCandidate[] {
  return observed.crashLoopedRuns.flatMap((run) => {
    if (run.status !== "failed") return [];
    const match = RECLAIM_EXHAUSTED_PATTERN.exec(run.lastError ?? "");
    if (!match) return [];
    return [
      candidate(
        "durable.reclaim-exhausted",
        { runId: run.runId },
        "A run kept crashing its worker and was stopped after repeated restarts.",
        "report",
        { workflowKey: run.workflowKey, restarts: Number(match[1]) },
      ),
    ];
  });
}

/** Runs every detector over one observation. Order is stable for tests and the audit log. */
export function detectRuntimeRepairFindings(
  observed: RuntimeRepairObservation,
  settings: RuntimeRepairSettings = RUNTIME_REPAIR_DEFAULT_SETTINGS,
): RuntimeRepairFindingCandidate[] {
  return [
    ...detectApprovalWaits(observed, settings),
    ...detectNoInboxApprovals(observed, settings),
    ...detectExpiryLag(observed, settings),
    ...detectDeadLetters(observed, settings),
    ...detectReclaimExhausted(observed),
  ];
}
