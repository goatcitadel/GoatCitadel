import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";

// Both kills are made ineffective (as when SIGKILL/taskkill is refused), so the leader stays alive.
vi.mock("./background-processes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./background-processes.js")>()),
  terminateShellProcessTree: vi.fn(),
  forceTerminateShellProcessTree: vi.fn(),
}));

import { executeTool, setShellExecTimeoutMsForTesting, setShellStdioCloseGraceMsForTesting } from "../tool-executor.js";
import { forceTerminateShellProcessTree } from "./background-processes.js";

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

describe("shell.exec when the force kill does not take effect", () => {
  let fixtureDir: string | undefined;
  let leaderPid: number | undefined;

  afterEach(async () => {
    setShellExecTimeoutMsForTesting();
    setShellStdioCloseGraceMsForTesting();
    if (leaderPid !== undefined) {
      try {
        process.kill(leaderPid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    if (fixtureDir) {
      await fs.rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it("settles within two graces with the timeout message instead of re-killing forever", async () => {
    fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "goat-force-kill-"));
    const script = path.join(fixtureDir, "linger.cjs");
    // Bounded lifetime so a broken run still releases the process.
    await fs.writeFile(script, `console.log("ready"); setTimeout(() => {}, 30000);`);
    setShellExecTimeoutMsForTesting(500);
    setShellStdioCloseGraceMsForTesting(400);

    const startedAt = Date.now();
    const result = await executeTool(
      {
        toolName: "shell.exec",
        args: { command: `"${process.execPath}" "${script}"` },
        agentId: "agent",
        sessionId: "sess-force-kill-failure",
      },
      policyConfig,
      storageStub,
    );
    leaderPid = typeof result.pid === "number" ? result.pid : undefined;

    expect(Date.now() - startedAt).toBeLessThan(500 + 2 * 400 + 4_000);
    expect(result).toMatchObject({ exitCode: -1 });
    expect(String(result.stderr)).toContain("shell.exec timed out after 500ms; process tree killed.");
    expect(forceTerminateShellProcessTree).toHaveBeenCalledTimes(1);
  }, 15_000);
});
