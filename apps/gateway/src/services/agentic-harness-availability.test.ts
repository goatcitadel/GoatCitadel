import { describe, expect, it, vi } from "vitest";
import { AGENTIC_HARNESS_REGISTRY, probeAgenticHarnessAvailability } from "./agentic-harness-availability.js";

describe("probeAgenticHarnessAvailability", () => {
  it("probes only Claude Code, OpenCode, and the governed scripted runner", () => {
    const supportedIds = ["claude_code", "opencode", "scripted_runner"];
    const resolveExecutable = vi.fn((command: string) => `/usr/local/bin/${command}`);

    const records = probeAgenticHarnessAvailability({
      env: { ANTHROPIC_API_KEY: "test-anthropic", OPENCODE_AUTH_TOKEN: "test-opencode" },
      now: () => "2026-05-05T00:00:00.000Z",
      resolveExecutable,
      permissions: { claude_code: true, scripted_runner: true },
      sandbox: { required: true, satisfied: true },
      sandboxByHarness: {
        opencode: {
          required: true,
          satisfied: false,
          reason: "OpenCode requires a sandbox for this run.",
        },
      },
      policyApprovedToolNames: ["memory.read", "artifact.write"],
    });

    expect(AGENTIC_HARNESS_REGISTRY.map((entry) => entry.harnessId)).toEqual(supportedIds);
    expect(records.map((record) => record.harnessId)).toEqual(supportedIds);
    expect(resolveExecutable.mock.calls).toEqual([["claude"], ["opencode"]]);
    expect(records).toMatchObject([
      {
        status: "callable",
        executablePath: "/usr/local/bin/claude",
        callable: true,
        reasons: [],
        sandboxRequired: true,
        sandboxSatisfied: true,
      },
      {
        status: "blocked",
        callable: false,
        reasons: [
          "sandbox: OpenCode requires a sandbox for this run.",
          "permission: Harness is not policy-approved for callable execution.",
        ],
      },
      { status: "callable", callable: true },
    ]);
  });

  it("marks scripted runner not configured until policy-approved tool names are provided", () => {
    const scriptedRunner = probeAgenticHarnessAvailability({
      env: {},
      now: () => "2026-05-05T00:00:00.000Z",
      resolveExecutable: () => undefined,
      permissions: { scripted_runner: true },
      sandbox: { required: true, satisfied: true },
      policyApprovedToolNames: [],
    }).find((record) => record.harnessId === "scripted_runner");

    expect(scriptedRunner).toMatchObject({
      status: "not_configured",
      callable: false,
      executablePath: undefined,
    });
    expect(scriptedRunner?.reasons).toContain(
      "config: No policy-approved tool names were provided for the scripted runner.",
    );
  });

  it("hides configured harness capability when the executable is missing", () => {
    const claude = probeAgenticHarnessAvailability({
      env: { ANTHROPIC_API_KEY: "test-anthropic" },
      now: () => "2026-05-05T00:00:00.000Z",
      resolveExecutable: () => undefined,
      permissions: { claude_code: true },
      sandbox: { required: true, satisfied: true },
    }).find((record) => record.harnessId === "claude_code");

    expect(claude).toMatchObject({
      status: "unavailable",
      callable: false,
      executablePath: undefined,
    });
    expect(claude?.reasons).toContain("executable: Executable not found. Checked: claude.");
  });
});
