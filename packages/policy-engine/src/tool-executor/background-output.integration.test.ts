import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";
import { executeTool, killAllBackgroundProcesses } from "../tool-executor.js";

const config: ToolPolicyConfig = {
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
const storage = {
  approvals: { get: async () => undefined },
  pendingApprovalActions: { find: async () => undefined, findFreshPending: async () => undefined },
} as unknown as Storage & AsyncStorage;
const SECRET = `ghp_${"a1B2".repeat(9)}`;

describe("shell.background_output", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "goat-background-output-"));
  });
  afterEach(async () => {
    killAllBackgroundProcesses();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const run = (toolName: string, args: Record<string, unknown>, sessionId = "chat") =>
    executeTool({ toolName, args, agentId: "assistant", sessionId } as ToolInvokeRequest, config, storage);

  it("reads what a real command printed and how it ended, with secrets hidden, in its own chat only", async () => {
    const script = path.join(dir, "print.cjs");
    await fs.writeFile(script, `console.log("built ${SECRET}"); console.error("one warning"); process.exitCode = 3;`);
    const started = await run("shell.exec_background", { command: `"${process.execPath}" "${script}"` });
    const pid = started.pid as number;
    const outputId = started.outputId as string;
    const output = await vi.waitFor(
      async () => {
        const result = await run("shell.background_output", { outputId });
        expect(result).toMatchObject({ outputId, running: false, stdout: expect.stringContaining("built") });
        expect(result.stderr).toContain("one warning");
        return result;
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(output).toMatchObject({ exitCode: 3, stderr: expect.stringContaining("one warning") });
    expect(JSON.stringify(output)).not.toContain(SECRET);
    await expect(run("shell.background_output", { pid }, "other-chat")).rejects.toThrow(/No background command/);
    await expect(run("shell.background_output", { pid: "x" })).rejects.toThrow(/requires the outputId/);
    await expect(run("shell.background_output", { pid })).resolves.toMatchObject({ outputId });
  });

  it("hides a token that crosses the point where long output is cut", async () => {
    const script = path.join(dir, "long.cjs");
    // One token every 50 bytes, so a cut falls inside one wherever it is made.
    await fs.writeFile(script, `console.log("${SECRET} ........\\n".repeat(4000));`);
    const { pid } = await run("shell.exec_background", { command: `"${process.execPath}" "${script}"` });
    const output = await vi.waitFor(
      async () => {
        const result = await run("shell.background_output", { pid });
        expect(result).toMatchObject({ running: false, stdoutTruncated: true });
        return result;
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(output.stdout).not.toMatch(/ghp_|a1B2/);
  });
});
