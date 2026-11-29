/**
 * Reads the Windows desktop app's watchdog log so System › Repairs can show restarts the Gateway could not see while
 * it was down (docs/RUNTIME_REPAIR_SWEEP.md, "Phase 4 as Built"). The watchdog writes `desktop-watchdog.jsonl` in the
 * launcher's runtime logs folder; the Gateway finds that folder from the startup-failure file the launcher already
 * names for it, under the same path-shape guard. Only reads: the log belongs to the desktop host.
 */
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT,
  RUNTIME_REPAIR_DESKTOP_RESTART_WINDOW_DAYS,
  redactSecretText,
  type RuntimeRepairDesktopRestart,
  type RuntimeRepairDesktopRestarts,
  type RuntimeRepairSweepSnapshot,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import { isStartupFailureRecordPath } from "../../startup-failure-record.js";
import { redactLocalHomePaths } from "../user-facing-failure-text.js";

export const DESKTOP_WATCHDOG_LOG_FILE = "desktop-watchdog.jsonl";

/** The watchdog keeps 200 short lines; reading the newest 256 KiB always covers them and bounds a damaged file. */
export const DESKTOP_WATCHDOG_LOG_READ_BYTES = 256 * 1024;
const MAX_LINE_LENGTH = 4096;
const MAX_REASON_LENGTH = 300;
const MAX_ATTEMPT = 100;
const SCHEMA_VERSION = 1;
const DAY_MS = 24 * 60 * 60_000;
const NOT_A_FILE = "ENOTFILE";

/** A system error code such as `EACCES`, or `unknown`: never the message, which can carry the log's path. */
function readFailureCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^E[A-Z]{2,15}$/u.test(code) ? code : "unknown";
}

/**
 * The watchdog log beside the launcher's startup-failure file, or undefined when the launcher did not start this
 * Gateway (Docker, a dev run) or named a path outside `<install>/runtime/logs`.
 */
export function desktopWatchdogLogPath(startupFailureFile: string | undefined): string | undefined {
  const target = startupFailureFile?.trim();
  if (!target || !isStartupFailureRecordPath(target)) return undefined;
  return path.join(path.dirname(path.resolve(target)), DESKTOP_WATCHDOG_LOG_FILE);
}

/** Adds the desktop app's restarts to a Repairs snapshot, read fresh on each request so a restart shows at once. */
export async function withDesktopRestarts(
  snapshot: RuntimeRepairSweepSnapshot,
  logPath: string | undefined,
  nowMs: number,
): Promise<RuntimeRepairSweepSnapshot> {
  return { ...snapshot, desktopRestarts: await readDesktopRestarts(logPath, nowMs) };
}

/** Reads the newest entries. Never throws: an unreadable log is reported as `unreadable`, never as no restarts. */
export async function readDesktopRestarts(
  logPath: string | undefined,
  nowMs: number,
): Promise<RuntimeRepairDesktopRestarts> {
  const empty = { entries: [], windowDays: RUNTIME_REPAIR_DESKTOP_RESTART_WINDOW_DAYS, skippedLines: 0 };
  if (!logPath) return { state: "unsupported", ...empty };
  let text: string | null;
  try {
    text = await readTail(logPath, DESKTOP_WATCHDOG_LOG_READ_BYTES);
  } catch (error) {
    // Only a bounded code: the path and message can name the operator's home folder.
    logger.warn("runtime repair could not read the desktop restart log", { code: readFailureCode(error) });
    return { state: "unreadable", ...empty };
  }
  // No log yet: the watchdog has never restarted anything.
  if (text === null) return { state: "available", ...empty };
  const since = nowMs - RUNTIME_REPAIR_DESKTOP_RESTART_WINDOW_DAYS * DAY_MS;
  const entries: Array<RuntimeRepairDesktopRestart & { atMs: number }> = [];
  let skippedLines = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const entry = parseLine(line);
    if (!entry) {
      skippedLines += 1;
      continue;
    }
    // A record dated after now (a clock change, a damaged line) would sort first and push real ones out.
    if (entry.atMs >= since && entry.atMs <= nowMs) entries.push(entry);
  }
  const newest = entries
    .sort((left, right) => right.atMs - left.atMs)
    .slice(0, RUNTIME_REPAIR_DESKTOP_RESTART_LIMIT)
    .map(({ atMs: _atMs, ...entry }) => entry);
  return { state: "available", entries: newest, windowDays: RUNTIME_REPAIR_DESKTOP_RESTART_WINDOW_DAYS, skippedLines };
}

/** The last `maxBytes` of the file without a partial first line, or null when the file does not exist. */
async function readTail(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    // Windows opens a folder for reading; anything but a regular file is not a log this reader can trust.
    if (!stats.isFile())
      throw Object.assign(new Error("The desktop restart log is not a regular file."), { code: NOT_A_FILE });
    const { size } = stats;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (length === size) return text;
    const firstBreak = text.indexOf("\n");
    return firstBreak === -1 ? "" : text.slice(firstBreak + 1);
  } finally {
    await handle.close();
  }
}

function parseLine(line: string): (RuntimeRepairDesktopRestart & { atMs: number }) | undefined {
  if (line.length > MAX_LINE_LENGTH) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const action = record.action;
  const atMs = typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
  if (
    record.schemaVersion !== SCHEMA_VERSION ||
    (action !== "restart" && action !== "give_up") ||
    !Number.isFinite(atMs) ||
    !isAttemptCount(record.attempt) ||
    !isAttemptCount(record.maxAttempts) ||
    typeof record.reason !== "string"
  ) {
    return undefined;
  }
  return {
    at: new Date(atMs).toISOString(),
    atMs,
    action,
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    reason: cleanReason(record.reason),
  };
}

function isAttemptCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_ATTEMPT;
}

/** The host bounds and flattens its reasons; this repeats both, then removes secrets and home folders. */
function cleanReason(reason: string): string {
  const flattened = reason.replace(/\s+/gu, " ").trim();
  const redacted = redactLocalHomePaths(redactSecretText(flattened).value);
  return redacted.length <= MAX_REASON_LENGTH ? redacted : `${redacted.slice(0, MAX_REASON_LENGTH - 1)}…`;
}
