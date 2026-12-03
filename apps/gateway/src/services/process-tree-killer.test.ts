import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "./process-tree-killer.js";

function fakeChild(state: { exitCode: number | null; signalCode: NodeJS.Signals | null }): ChildProcess {
  return Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn(), ...state }) as unknown as ChildProcess;
}

describe("terminateProcessTree after the leader exited", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("still signals the process group so descendants holding the pipes die", () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = fakeChild({ exitCode: 0, signalCode: null });

    terminateProcessTree({ child, label: "test", platform: "linux", posixProcessGroup: true, graceMs: 50 });

    expect(kill).toHaveBeenCalledWith(-4242, "SIGTERM");
    vi.advanceTimersByTime(50);
    expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("does not warn or escalate to SIGKILL when the group is already empty", () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    const warn = vi.fn();

    terminateProcessTree({
      child: fakeChild({ exitCode: 0, signalCode: null }),
      label: "test",
      platform: "linux",
      posixProcessGroup: true,
      logger: { warn },
    });

    vi.advanceTimersByTime(10_000);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalledWith(-4242, "SIGKILL");
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns early without a process group", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const child = fakeChild({ exitCode: 0, signalCode: null });

    terminateProcessTree({ child, label: "test", platform: "linux", posixProcessGroup: false });

    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("warns on Windows because taskkill cannot find the children of an exited pid", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const warn = vi.fn();
    const child = fakeChild({ exitCode: null, signalCode: "SIGTERM" });

    terminateProcessTree({ child, label: "test", platform: "win32", posixProcessGroup: false, logger: { warn } });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("descendants may still be running"), { pid: 4242 });
    expect(kill).not.toHaveBeenCalled();
  });
});
