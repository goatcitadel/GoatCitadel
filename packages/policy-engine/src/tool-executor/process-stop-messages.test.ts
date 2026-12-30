import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import type { ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => {
  const execFile = vi.fn();
  // git asks where the repository lives before it commits.
  Object.defineProperty(execFile, Symbol.for("nodejs.util.promisify.custom"), {
    value: vi.fn(async (_file: string, _args: string[], options: { cwd: string }) => ({
      stdout: [options.cwd, options.cwd, options.cwd].join("\n"),
      stderr: "",
    })),
  });
  return { execFile, spawn: vi.fn() };
});
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: mocked.execFile,
  spawn: mocked.spawn,
}));

import { executeTool } from "../tool-executor.js";

const folder = os.tmpdir();
const config = {
  profiles: { minimal: ["git.*", "tests.*"] },
  tools: { profile: "minimal", allow: [], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [folder],
    readOnlyRoots: [folder],
    networkAllowlist: [],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
} as ToolPolicyConfig;

/** A command that runs until something kills it. */
function startEndlessCommand() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => {
      queueMicrotask(() => child.emit("close", null, "SIGTERM"));
      return true;
    },
  });
  return child;
}

function run(toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const request = {
    toolName,
    args: { ...args, cwd: folder },
    agentId: "assistant",
    sessionId: "session",
    ...(signal ? { signal } : {}),
  } as ToolInvokeRequest;
  return executeTool(request, config, {} as never).then(
    () => "finished",
    (error: Error) => error.message,
  );
}

describe("a command the tool had to stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocked.spawn.mockImplementation(startEndlessCommand);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("names the package-script tool and points a longer run to shell.exec", async () => {
    const message = run("tests.run", {});
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await message).toContain("tests.run timed out after 120000ms; process tree killed.");
    expect(await message).toContain("For a longer run use shell.exec with timeoutMs.");
  });

  it("gives commit hooks 15 minutes, then says the commit may have been made", async () => {
    let settled = false;
    const message = run("git.commit", { message: "Change" }).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(899_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await message).toContain("the commit may or may not have been made");
    expect(await message).toContain("git.commit timed out after 900000ms; process tree killed.");
  });

  it("stops a commit when the run is cancelled", async () => {
    const stop = new AbortController();
    const message = run("git.commit", { message: "Change" }, stop.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    stop.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await message).toContain("the commit may or may not have been made");
    expect(await message).toContain("git.commit aborted; process tree killed.");
  });
});
