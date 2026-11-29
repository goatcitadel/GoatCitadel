/**
 * Runtime Repair Sweep contracts.
 *
 * A finding records stuck runtime state that the sweep observed. Phase 0 only
 * recorded when one appears and when it clears. Phase 1 adds one automatic
 * repair, behind `runtimeRepairSweepV1Enabled`: a dead-lettered run whose
 * failure looks temporary is recovered once through the durable owner. See
 * docs/RUNTIME_REPAIR_SWEEP.md.
 */

export const RUNTIME_REPAIR_DETECTOR_IDS = [
  "approval.resolved-wait-not-woken",
  "approval.wait-orphaned",
  "approval.no-inbox",
  "approval.expiry-lagging",
  "durable.dead-letter",
  "durable.reclaim-exhausted",
] as const;

export type RuntimeRepairDetectorId = (typeof RUNTIME_REPAIR_DETECTOR_IDS)[number];

/** The audit stream that holds finding transitions and repair attempts. */
export const RUNTIME_REPAIR_AUDIT_STREAM = "runtime_repairs" as const;

/** The actor every automatic repair is recorded under, in the repair log and in the owner's own history. */
export const RUNTIME_REPAIR_ACTOR_ID = "system:repair-sweep" as const;

/** Recipes the sweep can run. Each is code written ahead of time; a model never chooses or writes one. */
export const RUNTIME_REPAIR_RECIPE_IDS = ["durable.dead-letter.recover-once"] as const;

export type RuntimeRepairRecipeId = (typeof RUNTIME_REPAIR_RECIPE_IDS)[number];

/**
 * Durable workflows the dead-letter recipe may recover. Recovery checks the run's current eligibility.
 * A recovered chat turn starts again and may repeat tool calls. Settings may narrow this allowlist.
 */
export const RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS = [
  "chat.turn.execute",
  "memory.maintenance",
  "curator.tick",
] as const;

/** What a later phase may do with a finding (`automatic` findings may be repaired now). */
export type RuntimeRepairProposedTier = "automatic" | "proposed" | "report";

/** Typed references only. Never payloads, previews, or error bodies beyond a bounded summary. */
export interface RuntimeRepairSubject {
  runId?: string;
  approvalId?: string;
  deadLetterId?: string;
  sessionId?: string;
  workspaceId?: string;
}

/**
 * `observed`: seen, nothing done. `repairing`: an automatic repair is under way. `repaired`: it worked and the
 * finding clears once the sweep confirms it. `manual_required`: no automatic repair applies, or it ran and failed.
 * `cleared`: no longer seen.
 */
export type RuntimeRepairFindingState = "observed" | "repairing" | "repaired" | "manual_required" | "cleared";

export type RuntimeRepairOutcome = "succeeded" | "failed" | "not_eligible";

/** The last automatic repair decision for a finding. */
export interface RuntimeRepairAttempt {
  recipeId: RuntimeRepairRecipeId;
  outcome: RuntimeRepairOutcome;
  at: string;
  /** One plain-language sentence: what happened, or why nothing was done. */
  detail: string;
}

export interface RuntimeRepairFinding {
  findingId: string;
  detectorId: RuntimeRepairDetectorId;
  detectorVersion: number;
  fingerprint: string;
  subject: RuntimeRepairSubject;
  /** One plain-language sentence an operator can read. */
  summary: string;
  proposedTier: RuntimeRepairProposedTier;
  /** Small, secret-free facts that explain the finding (ages, kinds, a transient flag). */
  facts: Record<string, string | number | boolean>;
  state: RuntimeRepairFindingState;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Ticks that saw this finding in this Gateway process; the count starts again after a restart. */
  seenCount: number;
  clearedAt?: string;
  repair?: RuntimeRepairAttempt;
}

export interface RuntimeRepairDetectorStatus {
  detectorId: RuntimeRepairDetectorId;
  lastRunAt?: string;
  /** True when the detector hit its read limit, so some subjects were not checked. */
  truncated: boolean;
  lastError?: string;
}

/**
 * Why automatic repairs are not running: the flag is off, the deployment profile is `remote_hardened`, the hourly cap
 * was reached, or after a restart the repair log could not be read back a full hour (`history_unknown`). The last two
 * last until `pausedUntil`.
 */
export type RuntimeRepairAutomaticBlock = "flag_off" | "remote_hardened" | "hourly_cap" | "history_unknown";

export interface RuntimeRepairAutomaticStatus {
  enabled: boolean;
  blockedBy?: RuntimeRepairAutomaticBlock;
  pausedUntil?: string;
  /** Automatic repairs started in the last hour, and the cap. */
  attemptsLastHour: number;
  maxPerHour: number;
  /** Automatic recoveries allowed for any one run, counting the operator's own recoveries. */
  maxPerRun: number;
  /** Runs that stopped longer ago than this are left for the operator. */
  maxAgeHours: number;
  workflows: string[];
}

/** One thing the Windows desktop app's watchdog did, read from its restart log (`desktop-watchdog.jsonl`). */
export interface RuntimeRepairDesktopRestart {
  at: string;
  /** `restart`: it relaunched GoatCitadel after failed checks. `give_up`: it stopped trying until someone starts it. */
  action: "restart" | "give_up";
  /** Restarts within the watchdog's window when it acted, and its limit. */
  attempt: number;
  maxAttempts: number;
  /** What the watchdog saw, bounded and with secrets and home folders removed. Technical detail, not operator copy. */
  reason: string;
}

/**
 * Restarts by the Windows desktop app's watchdog (docs/RUNTIME_REPAIR_SWEEP.md, "Phase 4 as Built").
 * `unsupported`: GoatCitadel was not started by its launcher, so no desktop restart log applies (Docker, a dev run).
 * `unreadable`: the log exists but could not be read this time.
 */
export interface RuntimeRepairDesktopRestarts {
  state: "available" | "unsupported" | "unreadable";
  /** Restarts and give-ups in the last `windowDays` days, newest first, at most `RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT`. */
  entries: RuntimeRepairDesktopRestart[];
  windowDays: number;
  /** Log lines that were not valid watchdog records and were left out. */
  skippedLines: number;
}

export const RUNTIME_REPAIR_DESKTOP_RESTART_WINDOW_DAYS = 7;
export const RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT = 20;

export interface RuntimeRepairSweepSnapshot {
  /** `detect_only` until automatic repairs are allowed; then `automatic`. */
  mode: "detect_only" | "automatic";
  /** False until the first tick has run in this process. */
  ready: boolean;
  lastTickAt?: string;
  automatic: RuntimeRepairAutomaticStatus;
  /** Problems found in `assistant.runtimeRepair`; the defaults are used for every invalid value. */
  settingsProblems: string[];
  detectors: RuntimeRepairDetectorStatus[];
  /** Open findings, newest first. */
  open: RuntimeRepairFinding[];
  /** Findings that cleared recently in this process, newest first. */
  recentlyCleared: RuntimeRepairFinding[];
  /** Restarts by the desktop app's watchdog. Absent from a Gateway that does not read that log. */
  desktopRestarts?: RuntimeRepairDesktopRestarts;
}
