/**
 * Runtime Repair Sweep settings, read from `assistant.runtimeRepair` in the
 * config file. Thresholds and budgets live here rather than in constants so they
 * can be tuned without a new release (docs/RUNTIME_REPAIR_SWEEP.md, "What Cannot
 * Repair Itself").
 *
 * Validation is per value: anything missing or invalid falls back to its
 * default and is reported, so a bad value never stops the sweep or the Gateway.
 * The workflow list can only narrow the built-in list, never widen it.
 */
import { RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS } from "@goatcitadel/contracts";

export interface RuntimeRepairSettings {
  resolvedWaitGraceMs: number;
  orphanedWaitGraceMs: number;
  noInboxGraceMs: number;
  expiryLagMs: number;
  /** Lower-case text that also marks a failure as temporary, on top of the built-in list. */
  extraTransientMarkers: string[];
  automaticRecovery: {
    workflows: string[];
    /** Recoveries allowed for any one run, the operator's own included. */
    maxPerRun: number;
    /** Automatic repairs of any kind started within one rolling hour. */
    maxPerHour: number;
    /** A run that stopped longer ago than this is left for the operator. */
    maxAgeHours: number;
  };
}

export interface ResolvedRuntimeRepairSettings {
  settings: RuntimeRepairSettings;
  problems: string[];
}

const MINUTE_MS = 60_000;

const MINUTE_FIELDS = {
  resolvedWaitGraceMinutes: { key: "resolvedWaitGraceMs", defaultMinutes: 2 },
  orphanedWaitGraceMinutes: { key: "orphanedWaitGraceMs", defaultMinutes: 2 },
  noInboxGraceMinutes: { key: "noInboxGraceMs", defaultMinutes: 1 },
  expiryLagMinutes: { key: "expiryLagMs", defaultMinutes: 1 },
} as const satisfies Record<string, { key: keyof RuntimeRepairSettings; defaultMinutes: number }>;

export const RUNTIME_REPAIR_SETTING_BOUNDS = {
  graceMinutes: { min: 1, max: 60 },
  maxPerRun: { min: 1, max: 3 },
  maxPerHour: { min: 1, max: 20 },
  maxAgeHours: { min: 1, max: 168 },
  markers: { maxCount: 20, minLength: 3, maxLength: 60 },
} as const;

export const RUNTIME_REPAIR_DEFAULT_SETTINGS: RuntimeRepairSettings = Object.freeze({
  resolvedWaitGraceMs: 2 * MINUTE_MS,
  orphanedWaitGraceMs: 2 * MINUTE_MS,
  noInboxGraceMs: MINUTE_MS,
  expiryLagMs: MINUTE_MS,
  extraTransientMarkers: [],
  automaticRecovery: {
    workflows: [...RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS],
    maxPerRun: 1,
    maxPerHour: 5,
    maxAgeHours: 24,
  },
});

const TOP_LEVEL_KEYS = new Set([...Object.keys(MINUTE_FIELDS), "extraTransientMarkers", "automaticRecovery"]);
const RECOVERY_KEYS = new Set(["workflows", "maxPerRun", "maxPerHour", "maxAgeHours"]);
const MAX_REPORTED_PROBLEMS = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Names a config key in a problem message without echoing arbitrary operator text at length. */
function keyName(key: string): string {
  return key.length <= 40 ? key : `${key.slice(0, 39)}…`;
}

function readInteger(
  value: unknown,
  name: string,
  bounds: { min: number; max: number },
  fallback: number,
  problems: string[],
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    problems.push(`${name} must be a whole number from ${bounds.min} to ${bounds.max}; using ${fallback}.`);
    return fallback;
  }
  return value;
}

function readMarkers(value: unknown, problems: string[]): string[] {
  if (value === undefined) return [];
  const bounds = RUNTIME_REPAIR_SETTING_BOUNDS.markers;
  if (!Array.isArray(value)) {
    problems.push("extraTransientMarkers must be a list of text; using none.");
    return [];
  }
  const markers: string[] = [];
  for (const entry of value) {
    const marker = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (marker.length < bounds.minLength || marker.length > bounds.maxLength) {
      problems.push(
        `Each extraTransientMarkers entry must be ${bounds.minLength} to ${bounds.maxLength} characters; skipped one.`,
      );
      continue;
    }
    if (!markers.includes(marker)) markers.push(marker);
  }
  if (markers.length > bounds.maxCount) {
    problems.push(
      `extraTransientMarkers holds at most ${bounds.maxCount} entries; using the first ${bounds.maxCount}.`,
    );
  }
  return markers.slice(0, bounds.maxCount);
}

function readWorkflows(value: unknown, problems: string[]): string[] {
  const allowed: readonly string[] = RUNTIME_REPAIR_RECOVERABLE_WORKFLOWS;
  if (value === undefined) return [...allowed];
  if (!Array.isArray(value)) {
    problems.push("automaticRecovery.workflows must be a list; using the built-in list.");
    return [...allowed];
  }
  const workflows: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && allowed.includes(entry)) {
      if (!workflows.includes(entry)) workflows.push(entry);
      continue;
    }
    problems.push(
      // The rejected value is not echoed: the problem list reaches the API and the page, and a value could be anything.
      `automaticRecovery.workflows can only list ${allowed.join(", ")}; ignored an entry.`,
    );
  }
  return workflows;
}

function reportUnknownKeys(record: Record<string, unknown>, known: Set<string>, prefix: string, problems: string[]) {
  for (const key of Object.keys(record)) {
    if (!known.has(key)) problems.push(`Unknown setting ${prefix}${keyName(key)} ignored.`);
  }
}

/** Reads `assistant.runtimeRepair`. Never throws; every problem is reported and replaced by its default. */
export function resolveRuntimeRepairSettings(raw: unknown): ResolvedRuntimeRepairSettings {
  const defaults = RUNTIME_REPAIR_DEFAULT_SETTINGS;
  const problems: string[] = [];
  if (raw === undefined) return { settings: defaults, problems };
  if (!isRecord(raw)) {
    return { settings: defaults, problems: ["assistant.runtimeRepair must be an object; using the defaults."] };
  }
  reportUnknownKeys(raw, TOP_LEVEL_KEYS, "", problems);
  const minutes = Object.fromEntries(
    Object.entries(MINUTE_FIELDS).map(([name, { key, defaultMinutes }]) => [
      key,
      readInteger(raw[name], name, RUNTIME_REPAIR_SETTING_BOUNDS.graceMinutes, defaultMinutes, problems) * MINUTE_MS,
    ]),
  ) as Pick<RuntimeRepairSettings, "resolvedWaitGraceMs" | "orphanedWaitGraceMs" | "noInboxGraceMs" | "expiryLagMs">;

  let recoveryInput: Record<string, unknown> = {};
  if (isRecord(raw.automaticRecovery)) {
    recoveryInput = raw.automaticRecovery;
    reportUnknownKeys(recoveryInput, RECOVERY_KEYS, "automaticRecovery.", problems);
  } else if (raw.automaticRecovery !== undefined) {
    problems.push("automaticRecovery must be an object; using the defaults.");
  }
  const recoveryDefaults = defaults.automaticRecovery;
  const settings: RuntimeRepairSettings = {
    ...minutes,
    extraTransientMarkers: readMarkers(raw.extraTransientMarkers, problems),
    automaticRecovery: {
      workflows: readWorkflows(recoveryInput.workflows, problems),
      maxPerRun: readInteger(
        recoveryInput.maxPerRun,
        "automaticRecovery.maxPerRun",
        RUNTIME_REPAIR_SETTING_BOUNDS.maxPerRun,
        recoveryDefaults.maxPerRun,
        problems,
      ),
      maxPerHour: readInteger(
        recoveryInput.maxPerHour,
        "automaticRecovery.maxPerHour",
        RUNTIME_REPAIR_SETTING_BOUNDS.maxPerHour,
        recoveryDefaults.maxPerHour,
        problems,
      ),
      maxAgeHours: readInteger(
        recoveryInput.maxAgeHours,
        "automaticRecovery.maxAgeHours",
        RUNTIME_REPAIR_SETTING_BOUNDS.maxAgeHours,
        recoveryDefaults.maxAgeHours,
        problems,
      ),
    },
  };
  return {
    settings,
    problems:
      problems.length > MAX_REPORTED_PROBLEMS
        ? [...problems.slice(0, MAX_REPORTED_PROBLEMS), `${problems.length - MAX_REPORTED_PROBLEMS} more problems.`]
        : problems,
  };
}
