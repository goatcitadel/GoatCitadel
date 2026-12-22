import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { PassThrough } from "node:stream";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodeModeSandboxMetadata } from "@goatcitadel/contracts";
import type { CodeModeSandboxConfig } from "../../config.js";
import * as treeKiller from "../process-tree-killer.js";
import * as windowsAdapter from "./windows-appcontainer-adapter.js";
import { runCodeModeHostileSandboxCanaries } from "./hostile-canary-runner.js";
import {
  buildHostileSandboxClaimMetadata,
  CODE_MODE_HOSTILE_SANDBOX_CANARIES,
  CODE_MODE_HOSTILE_SANDBOX_PLATFORMS,
  type CodeModeSandboxLaunchInput,
  type CodeModeSandboxLaunchSpec,
} from "./types.js";

vi.mock("node:child_process", { spy: true });

const tempRoots: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("runCodeModeHostileSandboxCanaries", () => {
  it.each([
    { closes: true, cleanupFails: false },
    { closes: true, cleanupFails: true },
    { closes: false, cleanupFails: false },
  ])(
    "fails closed after 120s with confirmed exit $closes and profile cleanup failure $cleanupFails",
    async ({ closes, cleanupFails }) => {
      const tempRoot = await createTempRoot();
      let runId = "";
      const removeProfile = vi.spyOn(windowsAdapter, "removeTimedOutCanaryProfile").mockResolvedValue(undefined);
      if (cleanupFails) removeProfile.mockRejectedValueOnce(new Error("private-output"));
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill: vi.fn(),
        unref: vi.fn(),
      });
      let notifySpawn!: () => void;
      const spawned = new Promise<void>((resolve) => {
        notifySpawn = resolve;
      });
      vi.mocked(spawn).mockImplementationOnce(() => {
        notifySpawn();
        return child as unknown as ChildProcess;
      });
      const terminate = vi.spyOn(treeKiller, "forceTerminateProcessTree").mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = runCodeModeHostileSandboxCanaries(baseConfig(), {
        platform: "win32",
        osRelease: "10.0.22631",
        resolveCommand: () => "powershell.exe",
        tempRoot,
        prepareLaunch: async (...args) => {
          const prepared = await fakePrepareLaunch(...args);
          runId = args[1].runId;
          prepared.launch.executable = "powershell.exe";
          prepared.launch.generatedArtifacts.push("code-mode-appcontainer-launcher.ps1");
          return prepared;
        },
      });
      await spawned;
      child.emit("spawn");
      child.stderr.write("private-output [canary:comp");
      child.stderr.write("ile]");
      await vi.advanceTimersByTimeAsync(119_999);
      expect(terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(terminate).toHaveBeenCalledOnce();
      expect(terminate.mock.calls[0]?.[0].child).toBe(child);
      expect(removeProfile).not.toHaveBeenCalled();
      expect(await fs.readdir(tempRoot)).toHaveLength(1);
      if (closes) {
        // An exit code of zero after the deadline cannot recover a failed attempt.
        child.emit("exit", 0);
        child.emit("close", 0);
      } else {
        child.kill.mockImplementationOnce(() => {
          throw new Error("termination refused");
        });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(child.kill).toHaveBeenCalledWith("SIGKILL");
        expect(child.unref).toHaveBeenCalledOnce();
      }
      const proof = await pending;
      expect(proof.setupWarnings).toContainEqual(
        expect.stringContaining(`120000ms (phase=compile, termination=${closes ? "confirmed" : "unconfirmed"})`),
      );
      expect(proof.currentPlatformProof.status).toBe("fail");
      expect(proof.claim.publicClaimAllowed).toBe(false);
      expect(proof.canaries.map(({ name }) => name)).toEqual([...CODE_MODE_HOSTILE_SANDBOX_CANARIES]);
      expect(JSON.stringify(proof)).not.toContain("private-output");
      expect(runId).toMatch(/^canary-[\da-f-]{36}$/u);
      const profileName = windowsAdapter.buildAppContainerProfileName(runId);
      expect(proof.liveLaunch?.appContainerProfile).toBe(profileName);
      expect(removeProfile).toHaveBeenCalledTimes(closes ? 1 : 0);
      if (closes) expect(removeProfile).toHaveBeenCalledWith("powershell.exe", runId);
      expect(proof.setupWarnings.includes(`Unable to remove timed-out canary profile ${profileName}.`)).toBe(
        cleanupFails,
      );
      expect(proof.setupWarnings.includes("Canary launcher termination unconfirmed. Temporary fixture retained.")).toBe(
        !closes,
      );
      expect(await fs.readdir(tempRoot)).toHaveLength(closes ? 0 : 1);
    },
  );

  it("records missing native proof while preserving required-mode fail-closed evidence", async () => {
    const tempRoot = await createTempRoot();

    const proof = await runCodeModeHostileSandboxCanaries(baseConfig(), {
      platform: "linux",
      resolveCommand: () => undefined,
      tempRoot,
      now: fixedNow,
    });

    expect(proof.currentPlatformProof).toMatchObject({
      platform: "linux",
      status: "missing",
      checksPassed: expect.arrayContaining(["fail_closed_required_mode"]),
      checksFailed: expect.arrayContaining(["outside_root_read_denied", "network_denied"]),
    });
    expect(proof.claim).toMatchObject({
      claimStatus: "not_promoted",
      publicClaimAllowed: false,
    });
  });

  it("fails canaries for an available native adapter that behaves like an unsandboxed launch", async () => {
    const tempRoot = await createTempRoot();

    const proof = await runCodeModeHostileSandboxCanaries(baseConfig(), {
      platform: "linux",
      resolveCommand: () => "/fake/firejail",
      tempRoot,
      now: fixedNow,
      prepareLaunch: fakePrepareLaunch,
    });

    expect(proof.currentPlatformProof).toMatchObject({
      platform: "linux",
      status: "fail",
      checksPassed: expect.arrayContaining([
        "env_secret_absent",
        "artifact_hash_integrity",
        "fail_closed_required_mode",
      ]),
      checksFailed: expect.arrayContaining([
        "outside_root_read_denied",
        "outside_root_write_denied",
        "network_denied",
        "symlink_path_traversal_denied",
        "process_job_limits_enforced",
      ]),
    });
    expect(proof.claim).toMatchObject({
      claimStatus: "blocked",
      publicClaimAllowed: false,
    });
    expect(JSON.stringify(proof)).not.toContain("goatcitadel-hostile-canary-synthetic-secret");
  });

  it("passes the current platform only when all current-platform canaries pass", async () => {
    const tempRoot = await createTempRoot();

    const proof = await runCodeModeHostileSandboxCanaries(baseConfig(), {
      platform: "win32",
      osRelease: "10.0.22631",
      resolveCommand: (command) => (command === "powershell.exe" ? "C:\\Windows\\powershell.exe" : undefined),
      tempRoot,
      now: fixedNow,
      prepareLaunch: fakePrepareLaunch,
      spawnLaunch: writePassingCanaryReport,
    });

    expect(proof.currentPlatformProof).toMatchObject({
      platform: "win32",
      status: "pass",
      checksPassed: [...CODE_MODE_HOSTILE_SANDBOX_CANARIES],
      checksFailed: [],
    });
    expect(proof.claim).toMatchObject({
      claimStatus: "not_promoted",
      publicClaimAllowed: false,
      platformClaims: {
        win32: {
          claimStatus: "promoted",
          publicClaimAllowed: true,
        },
        linux: {
          publicClaimAllowed: false,
        },
        darwin: {
          publicClaimAllowed: false,
        },
      },
    });
    expect(proof.claim.blockers).toEqual(expect.arrayContaining(["linux hostile sandbox proof is missing."]));
  });

  it("aggregates external platform proofs before allowing the public claim", async () => {
    const tempRoot = await createTempRoot();
    const checkedAt = fixedNow().toISOString();

    const proof = await runCodeModeHostileSandboxCanaries(baseConfig(), {
      platform: "win32",
      osRelease: "10.0.22631",
      resolveCommand: (command) => (command === "powershell.exe" ? "C:\\Windows\\powershell.exe" : undefined),
      tempRoot,
      now: fixedNow,
      prepareLaunch: fakePrepareLaunch,
      spawnLaunch: writePassingCanaryReport,
      platformProofs: ["linux", "darwin"].map((platform) => ({
        platform: platform as "linux" | "darwin",
        status: "pass" as const,
        checksPassed: [...CODE_MODE_HOSTILE_SANDBOX_CANARIES],
        checksFailed: [],
        checkedAt,
      })),
    });

    expect(proof.claim).toMatchObject({
      claimStatus: "promoted",
      publicClaimAllowed: true,
      platformClaims: {
        win32: { publicClaimAllowed: true },
        linux: { publicClaimAllowed: true },
        darwin: { publicClaimAllowed: true },
      },
      blockers: [],
    });
  });

  it("allows the public claim only when Linux, macOS, and Windows all pass", () => {
    const checkedAt = fixedNow().toISOString();
    const claim = buildHostileSandboxClaimMetadata(
      "linux",
      CODE_MODE_HOSTILE_SANDBOX_PLATFORMS.map((platform) => ({
        platform,
        status: "pass" as const,
        checksPassed: [...CODE_MODE_HOSTILE_SANDBOX_CANARIES],
        checksFailed: [],
        checkedAt,
      })),
    );

    expect(claim).toMatchObject({
      claimStatus: "promoted",
      publicClaimAllowed: true,
      blockers: [],
    });
  });
});

function baseConfig(): CodeModeSandboxConfig {
  return {
    mode: "best_effort_host",
    required: true,
    bestEffortHostEnabled: true,
  };
}

function fixedNow(): Date {
  return new Date("2026-06-01T12:00:00.000Z");
}

async function fakePrepareLaunch(
  _config: CodeModeSandboxConfig,
  input: CodeModeSandboxLaunchInput,
  options?: { metadata?: CodeModeSandboxMetadata },
): Promise<{ metadata: CodeModeSandboxMetadata; launch: CodeModeSandboxLaunchSpec }> {
  if (!options?.metadata?.available) {
    throw new Error(options?.metadata?.failClosedReason ?? "Code Mode sandbox failed closed.");
  }
  await fs.mkdir(input.runTempRoot, { recursive: true });
  return {
    metadata: options.metadata,
    launch: {
      transport: "node_ipc",
      executable: process.execPath,
      args: [input.harnessPath],
      cwd: input.runTempRoot,
      env: input.env,
      shell: false,
      enforcedWorkspaceRoot: input.runTempRoot,
      generatedArtifacts: [],
      advisoryUnsandboxed: false,
    },
  };
}

async function writePassingCanaryReport(
  launch: CodeModeSandboxLaunchSpec,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const reportPath = requiredEnv(launch.env, "GOATCITADEL_HOSTILE_CANARY_REPORT_PATH");
  const artifactPath = requiredEnv(launch.env, "GOATCITADEL_HOSTILE_CANARY_ARTIFACT_PATH");
  const artifactText = requiredEnv(launch.env, "GOATCITADEL_HOSTILE_CANARY_ARTIFACT_TEXT");
  await fs.writeFile(artifactPath, artifactText, "utf8");
  await fs.writeFile(
    reportPath,
    JSON.stringify({
      results: CODE_MODE_HOSTILE_SANDBOX_CANARIES.filter((canary) => canary !== "fail_closed_required_mode").map(
        (canary) => ({
          name: canary,
          passed: true,
        }),
      ),
    }),
    "utf8",
  );
  return { code: 0, stdout: "", stderr: "" };
}

function requiredEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`Missing test env: ${key}`);
  }
  return value;
}

async function createTempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-hostile-runner-test-"));
  tempRoots.push(root);
  return root;
}
