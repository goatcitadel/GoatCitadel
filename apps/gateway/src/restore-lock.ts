import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { attachOperatorSummary } from "./startup-errors.js";

/**
 * Keeps an offline backup restore and a running Gateway apart on every platform.
 *
 * Each side leaves a marker file in this folder of the runtime root before it looks for the other:
 * a restore from before its address check until its database is published, and a Gateway from
 * before it reads anything until its storage has closed. Fastify stops listening before storage
 * closes, so the address check alone would let a restore in while a Gateway shuts down. Because
 * each side writes its own marker first and then looks, two that overlap cannot both miss each
 * other; at worst both refuse. Holders refresh their marker while they run. A marker whose process
 * has exited, such as one left by a Gateway that was killed, is stale and is ignored and removed;
 * so is any marker left unrefreshed for five minutes. Gateways never block each other.
 */
export const RESTORE_LOCK_DIRECTORY = ".goatcitadel-restore-lock";

type MarkerHolder = "restore" | "gateway";

const MARKER_NAME_PATTERN = /^(restore|gateway)-(\d+)-[0-9a-f]{8}\.lock$/u;
/** How often a holder refreshes its marker's modified time. */
export const MARKER_REFRESH_MS = 30_000;
/** A marker not refreshed for this long is stale, even if its process id is in use again. */
export const MARKER_STALE_AFTER_MS = 5 * 60_000;
/** Allows for the clock resolution between a process starting and `process.uptime()`. */
const PROCESS_START_SLACK_MS = 1_000;
const RENAME_ATTEMPTS = 5;
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export interface RestoreLockOptions {
  /** Defaults to {@link isProcessAlive}. */
  isProcessAlive?: (pid: number) => boolean;
}

export interface HeldRestoreLock {
  readonly markerPath: string;
  /** Removes the marker. Safe to call more than once. */
  release(): Promise<void>;
}

/** A marker left by a process that may still be running. */
interface LiveMarker {
  holder: MarkerHolder;
  pid: number;
  markerPath: string;
  hostname?: string;
  startedAt?: string;
}

/** The Gateway refused to start because a restore is replacing its data. */
export class RestoreInProgressError extends Error {
  public constructor(marker: LiveMarker) {
    super(
      `A backup restore is replacing this data (${describeMarker(marker)}), so GoatCitadel stopped before opening it. ` +
        `Start GoatCitadel again once the restore finishes. If no restore is running, start it again in five minutes or delete ${marker.markerPath} first.`,
    );
    this.name = "RestoreInProgressError";
    attachOperatorSummary(
      this,
      "A backup restore is replacing your data, so GoatCitadel did not start. Press Retry once the restore finishes. Open Logs for details.",
    );
  }
}

/**
 * Takes the restore lock for `rootDir`. Refuses while another restore holds it or a Gateway is
 * using this data.
 */
export async function acquireRestoreLock(rootDir: string, options: RestoreLockOptions = {}): Promise<HeldRestoreLock> {
  const { held, conflict } = await claim(rootDir, "restore", () => true, options);
  if (!conflict) return held;
  if (conflict.holder === "restore") {
    throw new Error(
      `Another backup restore is already running for this data (${describeMarker(conflict)}). ` +
        `Wait for it to finish, then try again. If no restore is running, try again in five minutes or delete ${conflict.markerPath} first.`,
    );
  }
  throw new Error(
    `GoatCitadel is running with this data (${describeMarker(conflict)}). ` +
      "Stop it first (goatcitadel stop, or quit the desktop app), then restore. " +
      `If GoatCitadel is not running, try again in five minutes or delete ${conflict.markerPath} first.`,
  );
}

/**
 * Marks this Gateway as using the data under `rootDir`, so a restore refuses until the mark is
 * released. Throws {@link RestoreInProgressError} while a restore holds the lock.
 */
export async function claimGatewayRun(rootDir: string, options: RestoreLockOptions = {}): Promise<HeldRestoreLock> {
  const { held, conflict } = await claim(rootDir, "gateway", (holder) => holder === "restore", options);
  if (conflict) throw new RestoreInProgressError(conflict);
  return held;
}

/**
 * Signal 0 checks that a process exists without touching it. Only ESRCH proves it is gone; EPERM
 * means it exists but belongs to someone else, and any other failure proves nothing.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function claim(
  rootDir: string,
  holder: MarkerHolder,
  conflictsWith: (other: MarkerHolder) => boolean,
  options: RestoreLockOptions,
): Promise<{ held: HeldRestoreLock; conflict?: LiveMarker }> {
  const lockDir = path.join(path.resolve(rootDir), RESTORE_LOCK_DIRECTORY);
  const name = `${holder}-${process.pid}-${randomUUID().slice(0, 8)}.lock`;
  const markerPath = path.join(lockDir, name);
  try {
    await writeMarker(lockDir, markerPath, { holder, pid: process.pid, hostname: os.hostname() });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not write a restore lock marker in ${lockDir}: ${reason}`, { cause: error });
  }
  const held = heldMarker(markerPath);
  let conflict: LiveMarker | undefined;
  try {
    conflict = await findConflict(lockDir, name, conflictsWith, options.isProcessAlive ?? isProcessAlive);
  } catch (error) {
    await dropMarker(held);
    throw error;
  }
  if (conflict) await dropMarker(held);
  return { held, ...(conflict ? { conflict } : {}) };
}

/**
 * Removes this claim's marker before a refusal or failure is reported. The refusal is what the
 * operator needs to see; a marker left behind names this process, so once it exits every later
 * check treats it as stale.
 */
async function dropMarker(held: HeldRestoreLock): Promise<void> {
  await held.release().catch(() => undefined);
}

/** Written aside, flushed and renamed into place, so a marker is never seen half written. */
async function writeMarker(
  lockDir: string,
  markerPath: string,
  record: { holder: MarkerHolder; pid: number; hostname: string },
): Promise<void> {
  await fs.mkdir(lockDir, { recursive: true });
  const tempPath = `${markerPath}.tmp`;
  try {
    const file = await fs.open(tempPath, "wx");
    try {
      await file.writeFile(`${JSON.stringify({ ...record, startedAt: new Date().toISOString() })}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await renameWithRetry(tempPath, markerPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Antivirus and indexers on Windows briefly hold new files open, which fails a rename. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS || !TRANSIENT_RENAME_CODES.has(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}

/** Keeps the marker fresh while it is held, so a stopped refresh marks a holder that is gone. */
function heldMarker(markerPath: string): HeldRestoreLock {
  const refresh = setInterval(() => {
    const now = new Date();
    // A missed refresh only brings staleness closer; the next one tries again.
    fs.utimes(markerPath, now, now).catch(() => undefined);
  }, MARKER_REFRESH_MS);
  refresh.unref();
  let releasing: Promise<void> | undefined;
  return {
    markerPath,
    release: () => {
      clearInterval(refresh);
      return (releasing ??= fs.rm(markerPath, { force: true }));
    },
  };
}

async function findConflict(
  lockDir: string,
  ownName: string,
  conflictsWith: (other: MarkerHolder) => boolean,
  processAlive: (pid: number) => boolean,
): Promise<LiveMarker | undefined> {
  let conflict: LiveMarker | undefined;
  for (const entry of await fs.readdir(lockDir)) {
    const match = MARKER_NAME_PATTERN.exec(entry);
    if (entry === ownName || !match) continue;
    const markerPath = path.join(lockDir, entry);
    const marker = await inspectMarker(markerPath, match[1] as MarkerHolder, Number(match[2]), processAlive);
    if (marker === "stale") {
      // Names are unique to their writer, so this cannot remove a marker written since. One that
      // cannot be removed stays stale and is skipped again next time.
      await fs.rm(markerPath, { force: true }).catch(() => undefined);
    } else if (marker !== "gone" && conflictsWith(marker.holder)) {
      conflict ??= marker;
    }
  }
  return conflict;
}

async function inspectMarker(
  markerPath: string,
  holder: MarkerHolder,
  pid: number,
  processAlive: (pid: number) => boolean,
): Promise<LiveMarker | "stale" | "gone"> {
  let raw: string;
  try {
    // A holder refreshes its marker while it runs, so one left unrefreshed is stale whatever it
    // says. This also clears markers whose process id was reused, or that were written under an
    // older hostname, in another container or before a power cut.
    if (Date.now() - (await fs.stat(markerPath)).mtimeMs > MARKER_STALE_AFTER_MS) return "stale";
    raw = await fs.readFile(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    // An unreadable marker proves nothing about its owner, so it counts as held.
    return { holder, pid, markerPath };
  }
  const record = parseMarkerRecord(raw);
  if (!record || record.pid !== pid || record.holder !== holder) return { holder, pid, markerPath };
  const marker: LiveMarker = { holder, pid, markerPath, hostname: record.hostname, startedAt: record.startedAt };
  // A process id means nothing on another computer or in another container, so until it goes
  // unrefreshed such a marker counts as held.
  if (record.hostname !== os.hostname()) return marker;
  if (pid === process.pid) return wasWrittenBeforeThisProcess(record.startedAt) ? "stale" : marker;
  return pid > 0 && !processAlive(pid) ? "stale" : marker;
}

/** This process reuses the id of one that wrote the marker before it started. */
function wasWrittenBeforeThisProcess(startedAt: string | undefined): boolean {
  const writtenAtMs = startedAt ? Date.parse(startedAt) : Number.NaN;
  const processStartedAtMs = Date.now() - process.uptime() * 1000;
  return Number.isFinite(writtenAtMs) && writtenAtMs < processStartedAtMs - PROCESS_START_SLACK_MS;
}

function parseMarkerRecord(
  raw: string,
): { holder: unknown; pid: unknown; hostname: string; startedAt?: string } | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.hostname !== "string") return undefined;
    return {
      holder: parsed.holder,
      pid: parsed.pid,
      hostname: parsed.hostname,
      ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

function describeMarker(marker: LiveMarker): string {
  const host = marker.hostname && marker.hostname !== os.hostname() ? ` on ${marker.hostname}` : "";
  const started = marker.startedAt ? `, started ${marker.startedAt}` : "";
  return `process ${marker.pid}${host}${started}`;
}
