import type { ChildProcess } from "node:child_process";
import { ShellOutputCapture, type CapturedShellOutput } from "./shell-output-capture.js";

/** Kept for each stream of each background command. */
const BACKGROUND_OUTPUT_MAX_BYTES = 64 * 1024;
/** Finished commands kept across all chats. Running ones are always kept. */
export const BACKGROUND_OUTPUT_FINISHED_LIMIT = 32;

interface BackgroundOutputRecord {
  readonly pid: number;
  readonly sessionId: string;
  readonly command: string;
  readonly startedAt: string;
  readonly stdout: ShellOutputCapture;
  readonly stderr: ShellOutputCapture;
  readonly exit?: Readonly<{ exitCode?: number; signal?: string; finishedAt: string }>;
  /** Nothing can print any more. A child of the command can keep printing after the command itself ends. */
  readonly closed?: true;
}

export interface BackgroundOutputSnapshot {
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

export function captureBackgroundOutput(child: ChildProcess, owner: { command: string; sessionId: string }): void {
  if (typeof child.pid !== "number") return;
  const record: BackgroundOutputRecord = {
    pid: child.pid,
    ...owner,
    startedAt: new Date().toISOString(),
    stdout: new ShellOutputCapture(BACKGROUND_OUTPUT_MAX_BYTES),
    stderr: new ShellOutputCapture(BACKGROUND_OUTPUT_MAX_BYTES),
  };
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
}

function dropOldFinished(entries: readonly BackgroundOutputRecord[]): readonly BackgroundOutputRecord[] {
  const extra = entries.filter((entry) => entry.exit).length - BACKGROUND_OUTPUT_FINISHED_LIMIT;
  if (extra <= 0) return entries;
  const dropped = new Set(entries.filter((entry) => entry.exit).slice(0, extra));
  return entries.filter((entry) => !dropped.has(entry));
}

/** What a background command of this chat has printed. The caller removes secrets before anyone sees it. */
export function readBackgroundOutput(sessionId: string, pid: number): BackgroundOutputSnapshot | undefined {
  const record = records.filter((entry) => entry.pid === pid && entry.sessionId === sessionId).at(-1);
  if (!record) return undefined;
  const read = (capture: ShellOutputCapture) => (record.closed ? capture.finish() : completeLines(capture.finish()));
  return {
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
