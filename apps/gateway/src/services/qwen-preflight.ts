import { setTimeout as sleep } from "node:timers/promises";
import { QwenStartupTimings } from "./qwen-bootstrap.js";

type Phase = "identity" | "binaries" | "memoryProbe" | "cacheDirectory" | "cacheIndex" | "backendPort" | "bridge";

// Raw OS errors can contain commands, paths, stderr or credentials. Only allow
// fixed diagnostic codes across the gateway event boundary.
const transient = new Set(["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "ETIMEDOUT", "EINTR"]);
const permanent = new Set(["ENOENT", "EACCES", "EPERM", "ENOTDIR", "EIO", "ENOSPC", "EINVAL"]);
function problem(phase: Phase, error: unknown) {
  const err = error as NodeJS.ErrnoException & { killed?: boolean };
  const code = err?.code;
  if (code === "EADDRINUSE" || code === "EADDRNOTAVAIL") {
    return { code, retry: phase === "backendPort" || phase === "bridge" };
  }
  if (phase === "memoryProbe" && err?.killed) return { code: "probe_timeout", retry: true };
  if (typeof code === "string" && transient.has(code)) return { code, retry: true };
  if (typeof code === "string" && permanent.has(code)) return { code, retry: false };
  return { code: phase === "memoryProbe" ? "probe_failed" : "invalid_or_unavailable", retry: false };
}

class PreflightError extends Error {
  constructor(readonly detail: Record<string, unknown>) {
    super("Qwen preflight failed");
  }
}

export function describeQwenPreflightError(error: unknown) {
  return { reason: "preflight", ...(error instanceof PreflightError ? error.detail : { phase: "unknown" }) };
}

// One retry shared by all parallel checks. Only idempotent checks and failed
// (unbound) listeners belong here. Never replay spawn, restore or inference.
export class QwenPreflight {
  readonly timings = new QwenStartupTimings();
  private readonly started = performance.now();
  private retried?: Phase;
  constructor(private readonly signal: AbortSignal) {}

  async check<T>(phase: Phase, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.timings.measure(phase, async () => {
      let attempt = this.signal;
      for (;;) {
        this.signal.throwIfAborted();
        try {
          return await task(attempt);
        } catch (error) {
          this.signal.throwIfAborted();
          const { code, retry } = problem(phase, error);
          const elapsedMs = Math.round(performance.now() - this.started);
          if (!retry || this.retried || elapsedMs >= 2000) {
            throw new PreflightError({
              phase,
              code: attempt.aborted ? "retry_timeout" : code,
              elapsedMs,
              retryPhase: this.retried,
              timings: { ...this.timings.ms },
            });
          }
          this.retried = phase;
          this.timings.ms[phase + "RetryAt"] = elapsedMs;
          await sleep(60, undefined, { signal: this.signal });
          attempt = AbortSignal.any([this.signal, AbortSignal.timeout(400)]);
        }
      }
    });
  }
}
