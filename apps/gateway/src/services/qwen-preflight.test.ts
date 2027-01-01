import { afterEach, expect, it, vi } from "vitest";
import { describeQwenPreflightError, QwenPreflight } from "./qwen-preflight.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  ["memoryProbe", { killed: true }],
  ["identity", { code: "EBUSY" }],
  ["binaries", { code: "EMFILE" }],
  ["cacheIndex", { code: "EAGAIN" }],
  ["cacheDirectory", { code: "EINTR" }],
  ["backendPort", { code: "EADDRNOTAVAIL" }],
  ["bridge", { code: "EADDRINUSE" }],
] as const)("retries a transient %s failure once within a shared budget", async (phase, error) => {
  const checks = new QwenPreflight(new AbortController().signal);
  const task = vi.fn(async () => "ready").mockRejectedValueOnce(error);
  await expect(checks.check(phase, task)).resolves.toBe("ready");
  expect(task).toHaveBeenCalledTimes(2);
  expect(checks.timings.ms[phase + "RetryAt"]).toBeGreaterThanOrEqual(0);
  const busy = vi.fn().mockRejectedValue({ code: "EBUSY" });
  const failure = await checks.check("cacheIndex", busy).catch(describeQwenPreflightError);
  expect(failure).toMatchObject({ reason: "preflight", phase: "cacheIndex", code: "EBUSY", retryPhase: phase });
  expect(busy).toHaveBeenCalledOnce();
});

it("reports the last failure without forwarding OS messages or unrecognized codes", async () => {
  const checks = new QwenPreflight(new AbortController().signal);
  const failed = vi.fn().mockRejectedValue({ code: "private-key", message: "secret path", stderr: "secret" });
  const diagnostic = await checks.check("binaries", failed).catch(describeQwenPreflightError);
  expect(diagnostic).toMatchObject({ phase: "binaries", code: "invalid_or_unavailable" });
  expect(JSON.stringify(diagnostic)).not.toMatch(/secret|private/);
  expect(failed).toHaveBeenCalledOnce();
  expect(describeQwenPreflightError(new Error("secret"))).toEqual({ reason: "preflight", phase: "unknown" });
});

it("does not retry a permanent access error, or a transient error after the deadline", async () => {
  const checks = new QwenPreflight(new AbortController().signal);
  const denied = vi.fn().mockRejectedValue({ code: "EACCES" });
  await expect(checks.check("identity", denied)).rejects.toThrow("preflight");
  expect(denied).toHaveBeenCalledOnce();
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 2100);
  const late = vi.fn().mockRejectedValue({ code: "EBUSY" });
  await expect(checks.check("cacheIndex", late)).rejects.toThrow("preflight");
  expect(late).toHaveBeenCalledOnce();
});

it("honors cancellation during retry backoff", async () => {
  const controller = new AbortController();
  const checks = new QwenPreflight(controller.signal);
  const task = vi.fn().mockRejectedValue({ code: "EAGAIN" });
  const pending = checks.check("identity", task);
  await vi.waitFor(() => expect(checks.timings.ms.identityRetryAt).toBeDefined(), { interval: 1 });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(task).toHaveBeenCalledOnce();
});

it("cancels a sibling probe's retry before fallback without aborting the launcher", async () => {
  const launcher = new AbortController();
  const checks = new QwenPreflight(launcher.signal);
  const probe = vi.fn().mockRejectedValue({ killed: true });
  const sibling = checks.check("memoryProbe", probe);
  const missing = checks.check("identity", vi.fn().mockRejectedValue({ code: "ENOENT" }));
  const failure = await checks.parallel([sibling, missing]).catch(describeQwenPreflightError);
  expect(failure).toMatchObject({ phase: "identity", code: "ENOENT" });
  await expect(sibling).rejects.toMatchObject({ name: "AbortError" });
  expect(probe).toHaveBeenCalledOnce();
  expect(launcher.signal.aborted).toBe(false);
});

it("stops waiting for an uncooperative retry and closes a late bridge", async () => {
  const checks = new QwenPreflight(new AbortController().signal);
  const timeout = new AbortController();
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  const close = vi.fn();
  let finish!: () => void;
  const late = new Promise<{ close(): void }>((resolve) => {
    finish = () => resolve({ close });
  });
  const open = vi.fn(() => late).mockRejectedValueOnce({ code: "EADDRINUSE" });
  const pending = checks.check("bridge", open, (bridge) => bridge.close()).catch(describeQwenPreflightError);
  await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  expect(deadline).toHaveBeenCalledWith(400);
  timeout.abort();
  expect(await pending).toMatchObject({ phase: "bridge", code: "retry_timeout" });
  expect(close).not.toHaveBeenCalled();
  finish();
  await late;
  expect(close).toHaveBeenCalledOnce();
});

it("times out a hung GPU retry without launching a third probe", async () => {
  const checks = new QwenPreflight(new AbortController().signal);
  const task = vi
    .fn(
      (signal: AbortSignal) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    )
    .mockRejectedValueOnce({ killed: true });
  const diagnostic = await checks.check("memoryProbe", task).catch(describeQwenPreflightError);
  expect(diagnostic).toMatchObject({ phase: "memoryProbe", code: "retry_timeout" });
  expect(task).toHaveBeenCalledTimes(2);
});
