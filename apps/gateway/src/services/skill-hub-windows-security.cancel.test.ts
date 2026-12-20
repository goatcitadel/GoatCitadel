import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeWorker extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public killed = false;
  public readonly kill = vi.fn(() => {
    this.killed = true;
    return true;
  });
  public readonly requestLines: string[] = [];

  public constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.requestLines.push(...chunk.split("\n").filter(Boolean));
    });
  }

  public requestId(index: number): string {
    return this.requestLines[index]!.split("|")[0]!;
  }
}

const workers: FakeWorker[] = [];
vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker;
  }),
}));

const { NodeExternalSourceWindowsSecurity } = await import("./external-source-windows-security.js");
const { NodeSkillHubWindowsSecurity, PowerShellSkillHubWindowsSecurityProtocol, SkillHubWindowsSecurityError } =
  await import("./skill-hub-windows-security.js");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

describe("Windows security worker cancellation", () => {
  beforeEach(() => {
    workers.length = 0;
    // The worker only runs on Windows; the spawned process is a fake, so pin the platform and the
    // SystemRoot it resolves powershell.exe from (unset on Linux CI, where it threw before spawning).
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("SystemRoot", "C:\\Windows");
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", realPlatform);
    vi.unstubAllEnvs();
  });

  describe.each([
    { name: "external source", create: () => new NodeExternalSourceWindowsSecurity(), deadline: 10_000 },
    { name: "Skill Hub", create: () => new NodeSkillHubWindowsSecurity(), deadline: 30_000 },
  ])("$name deadlines", ({ create, deadline }) => {
    const target = path.resolve("cancelled-attributes");
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(["before", "after"])("protects a request started %s another request was cancelled", async (order) => {
      const security = create();
      const controller = new AbortController();
      const first = security.inspectReparsePoint(target, controller.signal);
      const original = workers[0]!;
      await vi.advanceTimersByTimeAsync(deadline - 1_000);
      if (order === "after") controller.abort();
      const live = security.inspectReparsePoint(target, new AbortController().signal).catch((error: unknown) => error);
      if (order === "before") controller.abort();
      await expect(first).rejects.toMatchObject({ code: "cancelled" });
      const worker = workers.at(-1)!;
      if (order === "before") {
        expect(worker).toBe(original);
      } else {
        expect(original.killed).toBe(true);
        expect(worker).not.toBe(original);
        original.emit("exit", 1, null);
        original.stdin.emit("error", new Error("late write error"));
      }
      await vi.advanceTimersByTimeAsync(1_100);
      expect(worker.killed).toBe(false);
      original.stdout.write(`${original.requestId(0)}|ERR|\n`);
      worker.stdout.write(`${worker.requestId(worker.requestLines.length - 1)}|OK|1024\n`);
      await expect(live).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(worker.killed).toBe(true);
    });

    it("retires a worker with a missing cancelled reply once the live request finishes", async () => {
      const security = create();
      const controller = new AbortController();
      const first = security.inspectReparsePoint(target, new AbortController().signal);
      const second = security.inspectReparsePoint(target, controller.signal);
      const worker = workers[0]!;
      controller.abort();
      await expect(second).rejects.toMatchObject({ code: "cancelled" });
      worker.stdout.write(`${worker.requestId(0)}|OK|0\n`);
      await expect(first).resolves.toBe(false);
      expect(worker.killed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("cancels only the aborted request and keeps the shared worker serving the others", async () => {
    const protocol = new PowerShellSkillHubWindowsSecurityProtocol({ idleShutdownMs: Number.POSITIVE_INFINITY });
    const target = path.resolve("skill-hub-cancel-fixture");
    const cancelled = new AbortController();
    const first = protocol.request("attributes", target, "file", cancelled.signal);
    const second = protocol.request("acl", target, "file", new AbortController().signal);
    await vi.waitFor(() => expect(workers[0]?.requestLines).toHaveLength(2));
    const worker = workers[0]!;

    cancelled.abort();
    await expect(first).rejects.toEqual(new SkillHubWindowsSecurityError("cancelled"));

    // The worker may still finish the cancelled request; its late response is ignored, not fatal.
    worker.stdout.write(`${worker.requestId(0)}|OK|1024\n`);
    worker.stdout.write(`${worker.requestId(1)}|OK|S-1-5-21-1\n`);

    await expect(second).resolves.toBe("S-1-5-21-1");
    expect(worker.kill).not.toHaveBeenCalled();
    protocol.dispose();
  });

  describe("stalled worker retry", () => {
    const target = path.resolve("skill-hub-retry-fixture");
    const flush = () => vi.advanceTimersByTimeAsync(0);
    const settle = (promise: Promise<string>) =>
      promise.then(
        () => "resolved" as unknown,
        (error: unknown) => error,
      );

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("gives a fresh worker 30s, then retries once on a second worker", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol();
      const result = protocol.request("attributes", target, "file", new AbortController().signal);
      await flush();
      expect(workers).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(29_000);
      expect(workers[0]!.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(workers[0]!.kill).toHaveBeenCalled();
      expect(workers).toHaveLength(2);
      await flush();
      expect(workers[1]!.requestLines).toHaveLength(1);

      workers[1]!.stdout.write(`${workers[1]!.requestId(0)}|OK|32\n`);
      await expect(result).resolves.toBe("32");
      protocol.dispose();
    });

    it("uses the 10s timeout once the worker has answered, retries once, then fails", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol({ idleShutdownMs: Number.POSITIVE_INFINITY });
      const warm = protocol.request("attributes", target, "file", new AbortController().signal);
      await flush();
      workers[0]!.stdout.write(`${workers[0]!.requestId(0)}|OK|0\n`);
      await expect(warm).resolves.toBe("0");

      const settled = settle(protocol.request("attributes", target, "file", new AbortController().signal));
      await flush();
      await vi.advanceTimersByTimeAsync(10_100);
      expect(workers[0]!.kill).toHaveBeenCalled();
      expect(workers).toHaveLength(2);
      await flush();
      expect(workers[1]!.requestLines).toHaveLength(1);
      // The replacement worker is fresh, so it gets the 30s startup budget before the final failure.
      await vi.advanceTimersByTimeAsync(30_100);
      expect(workers).toHaveLength(2);
      await expect(settled).resolves.toEqual(new SkillHubWindowsSecurityError("command_failed"));
    });

    it("retries two pending requests once on a single fresh worker when one times out", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol();
      const first = protocol.request("attributes", target, "file", new AbortController().signal);
      const second = protocol.request("acl", target, "file", new AbortController().signal);
      await flush();
      expect(workers[0]!.requestLines).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(30_100);
      expect(workers[0]!.kill).toHaveBeenCalled();
      expect(workers).toHaveLength(2);
      await flush();
      expect(workers[1]!.requestLines).toHaveLength(2);

      workers[1]!.stdout.write(`${workers[1]!.requestId(0)}|OK|7\n`);
      workers[1]!.stdout.write(`${workers[1]!.requestId(1)}|OK|S-1-5-21-1\n`);
      await expect(first).resolves.toBe("7");
      await expect(second).resolves.toBe("S-1-5-21-1");
      expect(workers).toHaveLength(2);
      protocol.dispose();
    });

    it("retries on a fresh worker when the child exits with a request pending", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol();
      const result = protocol.request("attributes", target, "file", new AbortController().signal);
      await flush();
      expect(workers[0]!.requestLines).toHaveLength(1);

      workers[0]!.emit("exit", 1, null);
      await flush();
      expect(workers).toHaveLength(2);
      expect(workers[1]!.requestLines).toHaveLength(1);

      workers[1]!.stdout.write(`${workers[1]!.requestId(0)}|OK|5\n`);
      await expect(result).resolves.toBe("5");
      protocol.dispose();
    });

    it("does not retry a script ERR reply", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol();
      const settled = settle(protocol.request("acl", target, "file", new AbortController().signal));
      await flush();
      workers[0]!.stdout.write(`${workers[0]!.requestId(0)}|ERR|\n`);
      await expect(settled).resolves.toEqual(new SkillHubWindowsSecurityError("command_failed"));
      expect(workers).toHaveLength(1);
      protocol.dispose();
    });

    it("does not retry when the caller's signal is aborted", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol();
      const controller = new AbortController();
      const settled = settle(protocol.request("attributes", target, "file", controller.signal));
      await flush();
      controller.abort();
      await expect(settled).resolves.toEqual(new SkillHubWindowsSecurityError("cancelled"));
      await vi.advanceTimersByTimeAsync(31_000);
      expect(workers).toHaveLength(1);
      protocol.dispose();
    });

    it("reuses one worker for requests 500ms apart and shuts it down after 2s idle", async () => {
      const protocol = new PowerShellSkillHubWindowsSecurityProtocol();
      const first = protocol.request("attributes", target, "file", new AbortController().signal);
      await flush();
      workers[0]!.stdout.write(`${workers[0]!.requestId(0)}|OK|1\n`);
      await expect(first).resolves.toBe("1");

      await vi.advanceTimersByTimeAsync(500);
      const second = protocol.request("attributes", target, "file", new AbortController().signal);
      await flush();
      expect(workers).toHaveLength(1);
      workers[0]!.stdout.write(`${workers[0]!.requestId(1)}|OK|2\n`);
      await expect(second).resolves.toBe("2");

      await vi.advanceTimersByTimeAsync(1_900);
      expect(workers[0]!.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(workers[0]!.kill).toHaveBeenCalled();
    });
  });
});
