import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { kokoroInstallDir, kokoroSpeaker } from "./kokoro-catalog.js";
import { KOKORO_HELPER_FLAG, type KokoroHelperReply, type KokoroHelperRequest } from "./kokoro-helper-messages.js";

/** Longer than loading from a slow disk, or one long sentence on a slow computer, should ever take. */
const STALL_MS = 30_000;
/** The loaded model holds about 720 MB, so it is let go when nobody is listening. */
const IDLE_MS = 10 * 60_000;
/** All the helper needs from the Gateway's environment, which also holds secrets. */
const PASSED_ENVIRONMENT = ["SystemRoot", "windir", "TEMP", "TMP", "TMPDIR", "HOME", "LANG"];

interface Job {
  id: number;
  request: KokoroHelperRequest;
  signal?: AbortSignal;
  onAbort: () => void;
  resolve: (wav: Buffer) => void;
  reject: (error: unknown) => void;
}

export interface KokoroHelperOptions {
  /** Arguments that make Node run the helper. */
  command?: () => string[];
  stallMs?: number;
  idleMs?: number;
}

function helperCommand(): string[] {
  const fromSource = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(`./kokoro-helper-entry.${fromSource ? "ts" : "js"}`, import.meta.url));
  const command = [entry, KOKORO_HELPER_FLAG, kokoroInstallDir()];
  if (!fromSource) return command;
  return ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, ...command];
}

/**
 * Speaks through one helper process that stays loaded between replies. Requests are spoken one at a time, in order. A
 * crash in the speech library ends only the helper; the next request starts another.
 */
export class KokoroHelper {
  private readonly command: () => string[];
  private readonly stallMs: number;
  private readonly idleMs: number;
  private readonly waiting: Job[] = [];
  private active: Job | undefined;
  private child: ChildProcess | undefined;
  private stallTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private nextId = 1;

  public constructor(options: KokoroHelperOptions = {}) {
    this.command = options.command ?? helperCommand;
    this.stallMs = options.stallMs ?? STALL_MS;
    this.idleMs = options.idleMs ?? IDLE_MS;
  }

  /** Returns WAV. Aborting drops a waiting request at once, and stops one being spoken within about two sentences. */
  public speak(input: { text: string; voiceId: string; signal?: AbortSignal }): Promise<Buffer> {
    const { text, voiceId, signal } = input;
    return new Promise<Buffer>((resolve, reject) => {
      signal?.throwIfAborted();
      const id = this.nextId++;
      const job: Job = {
        id,
        request: { type: "speak", id, text, ...kokoroSpeaker(voiceId) },
        signal,
        onAbort: () => this.abandon(job),
        resolve,
        reject,
      };
      signal?.addEventListener("abort", job.onAbort, { once: true });
      this.waiting.push(job);
      this.next();
    });
  }

  /** Loads the model ahead of the first reply, which reports it if the helper can't start. */
  public warm(): void {
    this.start();
    this.next();
  }

  /** Ends the helper and anything it was asked to say. A later request starts it again. */
  public async stop(): Promise<void> {
    const child = this.child;
    const stopped = new Error("The speech helper was stopped.");
    for (const job of this.waiting.splice(0)) this.settle(job, () => job.reject(stopped));
    if (!child) return;
    await new Promise<void>((resolve) => {
      // Keep the program open until the process has really ended.
      child.ref();
      child.once("close", () => resolve());
      this.lose(child, stopped);
    });
  }

  private abandon(job: Job): void {
    this.settle(job, () => job.reject(job.signal?.reason));
    const index = this.waiting.indexOf(job);
    if (index >= 0) this.waiting.splice(index, 1);
    // The one being spoken keeps its place until the helper says it has stopped.
    else if (job === this.active) this.send({ type: "cancel", id: job.id });
  }

  private settle(job: Job, finish: () => void): void {
    job.signal?.removeEventListener("abort", job.onAbort);
    finish();
  }

  private next(): void {
    clearTimeout(this.idleTimer);
    if (this.active) return;
    this.active = this.waiting.shift();
    if (!this.active) {
      this.idleTimer = setTimeout(() => void this.stop(), this.idleMs);
      this.idleTimer.unref();
      return;
    }
    const problem = this.start();
    if (problem) {
      const job = this.active;
      this.active = undefined;
      this.settle(job, () => job.reject(problem));
      return this.next();
    }
    this.send(this.active.request);
    this.expectReply();
  }

  /** Returns the error when Windows refuses to start a process at all. */
  private start(): Error | undefined {
    if (this.child) return undefined;
    const environment = Object.fromEntries(
      PASSED_ENVIRONMENT.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    );
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, this.command(), {
        env: environment,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        // Lets the audio through as bytes rather than JSON.
        serialization: "advanced",
      });
    } catch (error) {
      return error as Error;
    }
    this.child = child;
    child.on("message", (message) => this.receive(child, message as KokoroHelperReply));
    child.once("error", (error) => this.lose(child, error));
    child.once("close", (code) => this.lose(child, new Error(`The speech helper ended unexpectedly (${code}).`)));
    // Neither the helper nor its channel should keep a finished program open.
    child.unref();
    child.channel?.unref();
    return undefined;
  }

  private send(message: KokoroHelperRequest): void {
    const child = this.child;
    if (!child?.connected) return;
    child.send(message, (error) => {
      if (error) this.lose(child, error);
    });
  }

  private expectReply(): void {
    clearTimeout(this.stallTimer);
    this.stallTimer = setTimeout(() => {
      if (this.child) this.lose(this.child, new Error("The speech helper stopped responding."));
    }, this.stallMs);
  }

  private receive(child: ChildProcess, message: KokoroHelperReply): void {
    if (child !== this.child) return;
    if (message.type === "unusable") return this.lose(child, new Error(message.message));
    if (!this.active) return;
    if (message.type === "ready") return this.expectReply();
    const job = this.active;
    if (message.id !== job.id) return;
    if (message.type === "progress") return this.expectReply();
    this.active = undefined;
    clearTimeout(this.stallTimer);
    if (message.type === "audio") this.settle(job, () => job.resolve(Buffer.from(message.wav)));
    else if (message.type === "failed") this.settle(job, () => job.reject(new Error(message.message)));
    this.next();
  }

  /** The helper is gone or useless: end it, fail what it was saying, and carry on with a new one if more is waiting. */
  private lose(child: ChildProcess, error: Error): void {
    if (child !== this.child) return;
    this.child = undefined;
    clearTimeout(this.stallTimer);
    clearTimeout(this.idleTimer);
    child.kill("SIGKILL");
    const job = this.active;
    this.active = undefined;
    if (job) this.settle(job, () => job.reject(error));
    if (this.waiting.length > 0) this.next();
  }
}
