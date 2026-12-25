import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { ShellOutputCapture, type CapturedShellOutput } from "./shell-output-capture.js";

/** Kept for each stream of each background command. */
const BACKGROUND_OUTPUT_MAX_BYTES = 64 * 1024;
/** Finished commands kept across all chats. Running ones are always kept. */
export const BACKGROUND_OUTPUT_FINISHED_LIMIT = 32;

interface BackgroundOutputRecord {
  readonly outputId: string;
  readonly pid: number;
  /** An earlier command of this chat had the same process number, so the number alone may mean either. */
  readonly sharesPid: boolean;
  readonly sessionId: string;
  readonly command: string;
  readonly startedAt: string;
  readonly stdout: ShellOutputCapture;
  readonly stderr: ShellOutputCapture;
  readonly exit?: Readonly<{ exitCode?: number; signal?: string; finishedAt: string }>;
  /** Nothing can print any more. A child of the command can keep printing after the command itself ends. */
  readonly closed?: true;
}

/** The system reuses process numbers, so a number can stand for more than one command. */
export interface SharedPid {
  sharedPid: { outputId: string; command: string; startedAt: string }[];
}

export interface BackgroundOutputSnapshot {
  outputId: string;
  pid: number;
  command: string;
  startedAt: string;
  running: boolean;
  exitCode?: number;
  signal?: string;
  finishedAt?: string;
  stdout: CapturedShellOutput;
  stderr: CapturedShellOutput;
}

// In memory only, like the process registry: a Gateway restart loses both.
let records: readonly BackgroundOutputRecord[] = [];
/** Every chat and process number seen, including commands whose output is gone. */
const seenPids = new Set<string>();

/** Returns the ID that reads this command's output, whatever later happens to its process number. */
export function captureBackgroundOutput(
  child: ChildProcess,
  owner: { command: string; sessionId: string },
): string | undefined {
  if (typeof child.pid !== "number") return undefined;
  const pidKey = `${child.pid}:${owner.sessionId}`;
  const record: BackgroundOutputRecord = {
    outputId: `out-${randomUUID().slice(0, 8)}`,
    pid: child.pid,
    sharesPid: seenPids.has(pidKey),
    ...owner,
    startedAt: new Date().toISOString(),
    stdout: new ShellOutputCapture(BACKGROUND_OUTPUT_MAX_BYTES),
    stderr: new ShellOutputCapture(BACKGROUND_OUTPUT_MAX_BYTES),
  };
  seenPids.add(pidKey);
  records = [...records, record];
  child.stdout?.on("data", (chunk: Buffer) => record.stdout.append(chunk));
  child.stderr?.on("data", (chunk: Buffer) => record.stderr.append(chunk));
  child.once("exit", (code, signal) => {
    const finished: BackgroundOutputRecord = {
      ...record,
      exit: {
        ...(typeof code === "number" ? { exitCode: code } : {}),
        ...(signal ? { signal } : {}),
        finishedAt: new Date().toISOString(),
      },
    };
    // Kept in the order they finished, so a long-lived server that just crashed is not the first to go.
    records = dropOldFinished([...records.filter((entry) => entry.stdout !== record.stdout), finished]);
  });
  child.once("close", () => {
    records = records.map((entry) => (entry.stdout === record.stdout ? { ...entry, closed: true } : entry));
  });
  return record.outputId;
}

function dropOldFinished(entries: readonly BackgroundOutputRecord[]): readonly BackgroundOutputRecord[] {
  const extra = entries.filter((entry) => entry.exit).length - BACKGROUND_OUTPUT_FINISHED_LIMIT;
  if (extra <= 0) return entries;
  const dropped = new Set(entries.filter((entry) => entry.exit).slice(0, extra));
  return entries.filter((entry) => !dropped.has(entry));
}

/**
 * What a background command of this chat has printed, by output ID or process number. A number that stood for more
 * than one command returns the ones to choose from. The caller removes secrets before anyone sees any of it.
 */
export function readBackgroundOutput(
  sessionId: string,
  command: string | number,
): BackgroundOutputSnapshot | SharedPid | undefined {
  const matches = records.filter(
    (entry) => entry.sessionId === sessionId && (entry.outputId === command || entry.pid === command),
  );
  const record = matches.at(-1);
  if (!record) return undefined;
  if (typeof command === "number" && matches.some((entry) => entry.sharesPid))
    return { sharedPid: matches.map(({ outputId, command, startedAt }) => ({ outputId, command, startedAt })) };
  const read = (capture: ShellOutputCapture) => (record.closed ? capture.finish() : completeLines(capture.finish()));
  return {
    outputId: record.outputId,
    pid: record.pid,
    command: record.command,
    startedAt: record.startedAt,
    running: !record.exit,
    ...record.exit,
    stdout: read(record.stdout),
    stderr: read(record.stderr),
  };
}

/** While more can still be printed, the last line may hold half a secret, which the redactor could not recognise. */
function completeLines(output: CapturedShellOutput): CapturedShellOutput {
  const whole = (text: string) => text.slice(0, text.lastIndexOf("\n") + 1);
  return output.omittedBytes > 0 ? { ...output, tail: whole(output.tail) } : { ...output, head: whole(output.head) };
}
