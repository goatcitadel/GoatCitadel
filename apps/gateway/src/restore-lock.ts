import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { attachOperatorSummary } from "./startup-errors.js";

/**
 * Keeps an offline backup restore and a running Gateway apart on every platform.
 *
 * Each side leaves a marker file in this folder of the runtime root before it looks for the other:
 * a restore from before its address check until its database is published, and a Gateway from
 * before it reads anything until its storage has closed. Fastify stops listening before storage
 * closes, so the address check alone would let a restore in while a Gateway shuts down. Because
 * each side writes its own marker first and then looks, two that overlap cannot both miss each
 * other; at worst both refuse. A marker whose process has exited, such as one left by a Gateway
 * that was killed, is stale and is ignored and removed. A marker from this computer (on Linux, also
 * from this process id namespace, which both sides must be able to read) counts as held while its
 * original process runs, even if long synchronous work stopped its refresh. Windows can reassign
 * a PID, so local Windows holders also record their kernel creation time. Holders refresh their marker
 * while they run, because a marker from another computer or container can only be judged by that:
 * it is ignored once left unrefreshed for five minutes, but stays in place, so a holder that was
 * only held up counts again from its next refresh. A restore also checks again just before it
 * changes any data. Gateways never block
 * each other. Only builds that write markers take part, so every Gateway using a runtime root must
 * still be stopped before a restore.
 */
export const RESTORE_LOCK_DIRECTORY = ".goatcitadel-restore-lock";

type MarkerHolder = "restore" | "gateway";

const MARKER_NAME_PATTERN = /^(restore|gateway)-(\d+)-[0-9a-f]{8}\.lock$/u;
/** How often a holder refreshes its marker's modified time. */
export const MARKER_REFRESH_MS = 30_000;
/** A marker whose process cannot be checked from here is stale once not refreshed for this long. */
export const MARKER_STALE_AFTER_MS = 5 * 60_000;
/** Allows for the clock resolution between a process starting and `process.uptime()`. */
const PROCESS_START_SLACK_MS = 1_000;
const RENAME_ATTEMPTS = 5;
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export interface RestoreLockOptions {
  /** Defaults to {@link isProcessAlive}. */
  isProcessAlive?: (pid: number) => boolean;
  /** Windows process creation FILETIME as a decimal string. Unknown means the live PID still blocks. */
  windowsCreationTime?: (pid: number) => Promise<string | undefined>;
  /**
   * Told when refreshing the marker starts failing, once until a refresh succeeds again. Checked
   * from another computer or container, a marker goes stale five minutes after its last refresh.
   */
  onRefreshError?: (error: unknown) => void;
}

export interface HeldRestoreLock {
  readonly markerPath: string;
  /** Removes the marker. Safe to call more than once. */
  release(): Promise<void>;
}

export interface RestoreLock extends HeldRestoreLock {
  /**
   * Refreshes the marker, then checks again that no Gateway or other restore has claimed this data.
   * Call it after long synchronous work, which stops the refresh, and before changing any data.
   * Throws if the marker is gone or another holder appeared.
   */
  confirm(): Promise<void>;
}

/** A marker left by a process that may still be running. */
interface LiveMarker {
  holder: MarkerHolder;
  pid: number;
  markerPath: string;
  hostname?: string;
  startedAt?: string;
  /** Written by a process whose id can be checked from here. */
  local?: boolean;
}

/** The Gateway refused to start because a restore is replacing its data. */
export class RestoreInProgressError extends Error {
  /** `cleanupNote` says that this start could not remove its own marker. */
  public constructor(marker: LiveMarker, cleanupNote = "") {
    super(
      `A backup restore is replacing this data (${describeMarker(marker)}), so GoatCitadel stopped before opening it. ` +
        `Start GoatCitadel again once the restore finishes. If no restore is running, ${staleMarkerAdvice(marker, "start it")}.` +
        cleanupNote,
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
export async function acquireRestoreLock(rootDir: string, options: RestoreLockOptions = {}): Promise<RestoreLock> {
  const { held, conflict, cleanupNote, recheck } = await claim(rootDir, "restore", () => true, options);
  if (conflict) throw restoreConflictError(conflict, cleanupNote);
  return {
    markerPath: held.markerPath,
    release: () => held.release(),
    confirm: async () => {
      await refreshOwnMarker(held.markerPath);
      // Refreshed first, then checked: a Gateway that starts after the refresh sees a live marker,
      // and one that started before has its own marker in place by now.
      const later = await recheck();
      if (later) throw restoreConflictError(later);
    },
  };
}

/**
 * Marks this Gateway as using the data under `rootDir`, so a restore refuses until the mark is
 * released. Throws {@link RestoreInProgressError} while a restore holds the lock.
 */
export async function claimGatewayRun(rootDir: string, options: RestoreLockOptions = {}): Promise<HeldRestoreLock> {
  const { held, conflict, cleanupNote } = await claim(rootDir, "gateway", (holder) => holder === "restore", options);
  if (conflict) throw new RestoreInProgressError(conflict, cleanupNote);
  return held;
}

function restoreConflictError(conflict: LiveMarker, cleanupNote = ""): Error {
  if (conflict.holder === "restore") {
    return new Error(
      `Another backup restore is already running for this data (${describeMarker(conflict)}). ` +
        `Wait for it to finish, then try again. If no restore is running, ${staleMarkerAdvice(conflict, "try")}.` +
        cleanupNote,
    );
  }
  return new Error(
    `GoatCitadel is running with this data (${describeMarker(conflict)}). ` +
      "Stop it first (goatcitadel stop, or quit the desktop app), then restore. " +
      `If GoatCitadel is not running, ${staleMarkerAdvice(conflict, "try")}.` +
      cleanupNote,
  );
}

/** A restore whose marker was removed as stale has lost the data to whoever removed it. */
async function refreshOwnMarker(markerPath: string): Promise<void> {
  const now = new Date();
  try {
    await fs.utimes(markerPath, now, now);
  } catch (error) {
    const reason =
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "was removed while the restore was getting ready"
        : `could not be refreshed: ${error instanceof Error ? error.message : String(error)}`;
    throw new Error(
      `This restore's lock marker ${markerPath} ${reason}, so the restore stopped before changing any data. ` +
        "Make sure GoatCitadel is stopped, then try again.",
      { cause: error },
    );
  }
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

const execFileAsync = promisify(execFile);
const WINDOWS_FILE_TIME = /^[1-9]\d{17}$/u;
let ownCreationTime: Promise<string | undefined> | undefined;

// Only this process's identity is stable for its lifetime. Never cache another PID's identity.
function ownWindowsCreationTime(): Promise<string | undefined> {
  return (ownCreationTime ??= queryWindowsCreationTime(process.pid));
}

/** Query metadata only. A denied, ambiguous or timed-out lookup never clears a lock. */
async function queryWindowsCreationTime(pid: number): Promise<string | undefined> {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return undefined;
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
  const query = [
    "$ErrorActionPreference = 'Stop'",
    "$owner = [System.Diagnostics.Process]::GetProcessById([int]$env:GOAT_LOCK_PID)",
    "try { $owner.StartTime.ToUniversalTime().ToFileTimeUtc() } finally { $owner.Dispose() }",
  ].join("; ");
  try {
    const { stdout } = await execFileAsync(
      path.join(shell, "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query],
      {
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 4096,
        env: {
          SystemRoot: systemRoot,
          PSModulePath: path.join(shell, "Modules"),
          GOAT_LOCK_PID: String(pid),
        },
      },
    );
    const value = stdout.trim();
    return WINDOWS_FILE_TIME.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function claim(
  rootDir: string,
  holder: MarkerHolder,
  conflictsWith: (other: MarkerHolder) => boolean,
  options: RestoreLockOptions,
): Promise<{
  held: HeldRestoreLock;
  conflict?: LiveMarker;
  cleanupNote: string;
  recheck: () => Promise<LiveMarker | undefined>;
}> {
  const lockDir = path.join(path.resolve(rootDir), RESTORE_LOCK_DIRECTORY);
  const name = `${holder}-${process.pid}-${randomUUID().slice(0, 8)}.lock`;
  const markerPath = path.join(lockDir, name);
  const pidNamespace = await ownPidNamespace();
  const windowsCreationTime = await ownWindowsCreationTime();
  try {
    await writeMarker(lockDir, markerPath, {
      holder,
      pid: process.pid,
      hostname: os.hostname(),
      ...(windowsCreationTime ? { windowsCreationTime } : {}),
      ...(pidNamespace ? { pidNamespace } : {}),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not write a restore lock marker in ${lockDir}: ${reason}`, { cause: error });
  }
  const held = heldMarker(markerPath, options.onRefreshError);
  const recheck = () => findConflict(lockDir, name, conflictsWith, options, pidNamespace);
  let conflict: LiveMarker | undefined;
  try {
    conflict = await recheck();
  } catch (error) {
    const cleanupNote = await dropMarker(held);
    if (!cleanupNote) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not check the restore lock folder ${lockDir}: ${reason}${cleanupNote}`, { cause: error });
  }
  const cleanupNote = conflict ? await dropMarker(held) : "";
  return { held, recheck, cleanupNote, ...(conflict ? { conflict } : {}) };
}

/** Longest removal error quoted after a refusal. */
const CLEANUP_REASON_MAX = 200;

/**
 * Removes this claim's marker before a refusal or failure is reported. The refusal stays the
 * message; a marker that could not be removed is named after it, because until this process exits
 * later checks count it as held.
 */
async function dropMarker(held: HeldRestoreLock): Promise<string> {
  try {
    await held.release();
    return "";
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, CLEANUP_REASON_MAX);
    return ` This process could not remove its own lock marker ${held.markerPath} (${reason}); later checks ignore it once this process exits.`;
  }
}

/** Written aside, flushed and renamed into place, so a marker is never seen half written. */
async function writeMarker(
  lockDir: string,
  markerPath: string,
  record: { holder: MarkerHolder; pid: number; hostname: string; pidNamespace?: string; windowsCreationTime?: string },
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

/**
 * Keeps the marker fresh while it is held. Where the holder's process cannot be checked, a stopped
 * refresh marks a holder that is gone.
 */
function heldMarker(markerPath: string, onRefreshError: ((error: unknown) => void) | undefined): HeldRestoreLock {
  let stopped = false;
  let failing = false;
  const refresh = setInterval(() => {
    const now = new Date();
    // A missed refresh only brings staleness closer, and the next one tries again, so a run of
    // failures is reported once.
    fs.utimes(markerPath, now, now).then(
      () => {
        failing = false;
      },
      (error: unknown) => {
        if (!failing && !stopped) reportRefreshError(onRefreshError, error);
        failing = true;
      },
    );
  }, MARKER_REFRESH_MS);
  refresh.unref();
  let released = false;
  let releasing: Promise<void> | undefined;
  return {
    markerPath,
    release: () => {
      stopped = true;
      clearInterval(refresh);
      if (released) return Promise.resolve();
      // Calls at the same time share one removal. A failed one is forgotten, so the next call tries
      // again instead of repeating the old failure.
      releasing ??= fs.rm(markerPath, { force: true }).then(
        () => {
          released = true;
        },
        (error: unknown) => {
          releasing = undefined;
          throw error;
        },
      );
      return releasing;
    },
  };
}

function reportRefreshError(onRefreshError: ((error: unknown) => void) | undefined, error: unknown): void {
  try {
    onRefreshError?.(error);
  } catch (reportError) {
    // A report that fails must not become an unhandled rejection that stops the process holding
    // the lock, so it falls back to a process warning.
    const reason = reportError instanceof Error ? reportError.message : String(reportError);
    process.emitWarning(`Could not report a failed restore lock refresh: ${reason}`);
  }
}

async function findConflict(
  lockDir: string,
  ownName: string,
  conflictsWith: (other: MarkerHolder) => boolean,
  options: RestoreLockOptions,
  pidNamespace: string | undefined,
): Promise<LiveMarker | undefined> {
  let conflict: LiveMarker | undefined;
  for (const entry of await fs.readdir(lockDir)) {
    const match = MARKER_NAME_PATTERN.exec(entry);
    if (entry === ownName || !match) continue;
    const markerPath = path.join(lockDir, entry);
    const holder = match[1] as MarkerHolder;
    const marker = await inspectMarker(markerPath, holder, Number(match[2]), {
      processAlive: options.isProcessAlive ?? isProcessAlive,
      windowsCreationTime: conflictsWith(holder)
        ? (options.windowsCreationTime ?? queryWindowsCreationTime)
        : undefined,
      pidNamespace,
    });
    if (marker === "dead") {
      // Only the process that wrote a marker refreshes it, and that process is gone, so nothing can
      // bring this one back between the check and the removal. One that cannot be removed is
      // skipped again next time.
      await fs.rm(markerPath, { force: true }).catch(() => undefined);
    } else if (marker !== "expired" && marker !== "gone" && conflictsWith(marker.holder)) {
      conflict ??= marker;
    }
  }
  return conflict;
}

async function inspectMarker(
  markerPath: string,
  holder: MarkerHolder,
  pid: number,
  here: {
    processAlive: (pid: number) => boolean;
    windowsCreationTime: RestoreLockOptions["windowsCreationTime"];
    pidNamespace: string | undefined;
  },
): Promise<LiveMarker | "dead" | "expired" | "gone"> {
  let raw: string;
  let refreshedAtMs: number;
  try {
    refreshedAtMs = (await fs.stat(markerPath)).mtimeMs;
    raw = await fs.readFile(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    // An unreadable marker proves nothing about its owner, so it counts as held.
    return { holder, pid, markerPath };
  }
  // Holders refresh their marker while they run. That is the only sign of life for a marker whose
  // process cannot be checked from here: one written under an older hostname, in another
  // container, or that cannot be read. An expired one is ignored but left in place: its holder may
  // only have been held up, and removing it here could race that holder's next refresh.
  const unrefreshed = Date.now() - refreshedAtMs > MARKER_STALE_AFTER_MS;
  const record = parseMarkerRecord(raw);
  if (!record || record.pid !== pid || record.holder !== holder) {
    return unrefreshed ? "expired" : { holder, pid, markerPath };
  }
  // A process id can be checked only on the same computer and, on Linux, in the same process id
  // namespace: two containers can share a hostname but not their process ids. A Linux process that
  // cannot read its namespace cannot tell, so it judges every marker by its refresh.
  const namespaceKnown = here.pidNamespace !== undefined || process.platform !== "linux";
  const local = namespaceKnown && record.hostname === os.hostname() && record.pidNamespace === here.pidNamespace;
  const marker: LiveMarker = {
    holder,
    pid,
    markerPath,
    hostname: record.hostname,
    startedAt: record.startedAt,
    local,
  };
  if (!local || pid <= 0) return unrefreshed ? "expired" : marker;
  // Here the process is checked instead. A holder busy with long synchronous work, such as a SQLite
  // integrity check, misses its refreshes but still runs, so it keeps the data.
  if (pid !== process.pid && !here.processAlive(pid)) return "dead";

  // Treat malformed records conservatively. A wall-clock correction can put the marker
  // before a live Windows process's creation, so compare only two kernel identities.
  const writtenAt = record.startedAt ? Date.parse(record.startedAt) : Number.NaN;
  if (!Number.isFinite(writtenAt) || new Date(writtenAt).toISOString() !== record.startedAt) return marker;
  if (pid === process.pid && process.platform !== "win32") {
    // Preserve the existing same-process PID reuse check on other platforms.
    return writtenAt < Date.now() - process.uptime() * 1000 - PROCESS_START_SLACK_MS ? "dead" : marker;
  }
  // Older builds and failed lookups provide no proof that a live PID was reassigned.
  if (!record.windowsCreationTime || !WINDOWS_FILE_TIME.test(record.windowsCreationTime)) return marker;
  const current = pid === process.pid ? await ownWindowsCreationTime() : await here.windowsCreationTime?.(pid);
  return current && WINDOWS_FILE_TIME.test(current) && current !== record.windowsCreationTime ? "dead" : marker;
}

function parseMarkerRecord(raw: string):
  | {
      holder: unknown;
      pid: unknown;
      hostname: string;
      startedAt?: string;
      pidNamespace?: string;
      windowsCreationTime?: string;
    }
  | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.hostname !== "string") return undefined;
    return {
      holder: parsed.holder,
      pid: parsed.pid,
      hostname: parsed.hostname,
      ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
      ...(typeof parsed.windowsCreationTime === "string" ? { windowsCreationTime: parsed.windowsCreationTime } : {}),
      ...(typeof parsed.pidNamespace === "string" ? { pidNamespace: parsed.pidNamespace } : {}),
    };
  } catch {
    return undefined;
  }
}

let pidNamespaceRead: Promise<string | undefined> | undefined;

/**
 * This process's process id namespace on Linux, such as `pid:[4026531836]`, so a marker written in
 * another container that shares this hostname is not judged by process ids that mean nothing here.
 * Other platforms have none.
 */
function ownPidNamespace(): Promise<string | undefined> {
  pidNamespaceRead ??=
    process.platform === "linux" ? fs.readlink("/proc/self/ns/pid").catch(() => undefined) : Promise.resolve(undefined);
  return pidNamespaceRead;
}

/**
 * What to do about a marker that may have been left behind. Only a marker that can't be checked from
 * here expires on its own; one whose process can be checked lasts while that process runs.
 */
function staleMarkerAdvice(marker: LiveMarker, retry: string): string {
  return marker.local
    ? `delete ${marker.markerPath}, then ${retry} again`
    : `${retry} again in five minutes or delete ${marker.markerPath} first`;
}

function describeMarker(marker: LiveMarker): string {
  const host = marker.hostname && marker.hostname !== os.hostname() ? ` on ${marker.hostname}` : "";
  const started = marker.startedAt ? `, started ${marker.startedAt}` : "";
  return `process ${marker.pid}${host}${started}`;
}
