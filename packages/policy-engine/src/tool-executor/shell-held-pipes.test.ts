import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";
import { executeTool, setShellExecTimeoutMsForTesting, setShellStdioCloseGraceMsForTesting } from "../tool-executor.js";

// B4-1: a descendant that inherits the command's stdout/stderr and outlives the
// command keeps Node's `close` from ever firing. The executor must still settle.

const GRACE_MS = 1_500;
const SLACK_MS = 4_000;
const policyConfig: ToolPolicyConfig = {
  profiles: { minimal: ["session.status"] },
  tools: { profile: "minimal", allow: [], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: ["./workspace"],
    readOnlyRoots: ["./skills"],
    networkAllowlist: [],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};
const storageStub = {
  approvals: { get: async () => undefined },
  pendingApprovalActions: { find: async () => undefined, findFreshPending: async () => undefined },
} as unknown as Storage & AsyncStorage;

describe("shell.exec when a descendant holds the output pipes", () => {
  let fixtureDir: string;
  let command: string;
  let emitWarning: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "goat-held-pipes-"));
    const script = path.join(fixtureDir, "leave-grandchild.cjs");
    const pidFile = path.join(fixtureDir, "grandchild.pid");
    // The grandchild inherits stdout/stderr and has a bounded lifetime so a broken run still releases it.
    // On Windows only a detached descendant keeps the pipes open after its parent exits; on POSIX it must
    // stay in the leader's process group so the group kill can reach it.
    await fs.writeFile(
      script,
      `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit", windowsHide: true, detached: process.platform === "win32" });
        writeFileSync(process.argv[2], String(child.pid));
        console.log("grandchild " + child.pid);
        child.unref();
      `,
    );
    command = `"${process.execPath}" "${script}" "${pidFile}"`;
    setShellStdioCloseGraceMsForTesting(GRACE_MS);
    // On Windows the killer warns that descendants may survive; keep that out of the test output.
    emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    setShellExecTimeoutMsForTesting();
    setShellStdioCloseGraceMsForTesting();
    emitWarning.mockRestore();
    const pid = await readGrandchildPid();
    if (pid !== undefined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  async function readGrandchildPid(): Promise<number | undefined> {
    try {
      const pid = Number(await fs.readFile(path.join(fixtureDir, "grandchild.pid"), "utf8"));
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  async function waitForGrandchildPid(): Promise<number> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const pid = await readGrandchildPid();
      if (pid !== undefined) {
        return pid;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the fixture never reported its grandchild pid");
  }

  const request = (signal?: AbortSignal): ToolInvokeRequest => ({
    toolName: "shell.exec",
    args: { command },
    agentId: "agent",
    sessionId: "sess-held-pipes",
    ...(signal ? { signal } : {}),
  });

  it("settles with the exit code and a note when the command exits but a descendant holds its pipes", async () => {
    const startedAt = Date.now();
    const result = await executeTool(request(), policyConfig, storageStub);
    expect(Date.now() - startedAt).toBeLessThan(GRACE_MS + SLACK_MS);
    const grandchildPid = await waitForGrandchildPid();
    expect(result).toMatchObject({ exitCode: 0 });
    expect(String(result.stdout)).toContain(`grandchild ${grandchildPid}`);
    expect(String(result.stderr)).toContain("Output streams were still held by a background process");
  }, 15_000);

  it("settles with the timeout message when the timeout fires after the leader exited", async () => {
    // Generous headroom so the leader has exited before the timeout fires, even on a loaded machine.
    setShellExecTimeoutMsForTesting(3_000);
    setShellStdioCloseGraceMsForTesting(3_000);
    const startedAt = Date.now();
    const result = await executeTool(request(), policyConfig, storageStub);
    expect(Date.now() - startedAt).toBeLessThan(3_000 + 3_000 + SLACK_MS);
    expect(result).toMatchObject({ exitCode: -1 });
    expect(String(result.stderr)).toContain("shell.exec timed out after 3000ms; process tree killed.");
    if (process.platform === "win32") {
      expect(emitWarning).toHaveBeenCalledWith(
        expect.stringContaining("descendants may still be running"),
        expect.anything(),
      );
    }
  }, 15_000);

  it("settles with the abort message when Stop arrives after the leader exited", async () => {
    setShellStdioCloseGraceMsForTesting(3_000);
    const controller = new AbortController();
    const pending = executeTool(request(controller.signal), policyConfig, storageStub);
    try {
      await waitForGrandchildPid();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const abortedAt = Date.now();
      controller.abort();
      const result = await pending;
      expect(Date.now() - abortedAt).toBeLessThan(3_000 + SLACK_MS);
      expect(result).toMatchObject({ exitCode: -1 });
      expect(String(result.stderr)).toContain("shell.exec aborted; process tree killed.");
    } finally {
      controller.abort();
      await pending;
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "kills the descendant when Stop arrives after the leader exited",
    async () => {
      setShellStdioCloseGraceMsForTesting(3_000);
      const controller = new AbortController();
      const pending = executeTool(request(controller.signal), policyConfig, storageStub);
      try {
        const grandchildPid = await waitForGrandchildPid();
        // The leader exits right after reporting the pid; the group is then signalled with no live leader.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(isAlive(grandchildPid)).toBe(true);
        controller.abort();
        await pending;
        await waitUntilGone(grandchildPid);
      } finally {
        controller.abort();
        await pending;
      }
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "force-kills a live command that ignores SIGTERM before settling on timeout",
    async () => {
      const script = path.join(fixtureDir, "ignore-sigterm.cjs");
      // Bounded lifetime so a broken run still releases the process; it holds the pipes while it runs.
      await fs.writeFile(script, `process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 30000);`);
      setShellExecTimeoutMsForTesting(500);
      setShellStdioCloseGraceMsForTesting(400);
      const result = await executeTool(
        { ...request(), args: { command: `"${process.execPath}" "${script}"` } },
        policyConfig,
        storageStub,
      );
      try {
        expect(String(result.stderr)).toContain("shell.exec timed out after 500ms; process tree killed.");
        const pid = result.pid as number;
        // The call may only report the tree killed once the leader is really gone (allow the kernel to reap).
        await waitUntilGone(pid, 500);
      } finally {
        const pid = result.pid;
        if (typeof pid === "number" && isAlive(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    },
    15_000,
  );
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pid: number, withinMs = 6_000): Promise<void> {
  for (let attempt = 0; attempt < withinMs / 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`process ${pid} is still running`);
}
