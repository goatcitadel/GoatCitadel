import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest, ToolPolicyConfig } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { executeTool } from "./tool-executor.js";
import { createDefaultToolRegistry, DESKTOP_ERRAND_TOOL_NAME } from "./tool-registry.js";

const request: ToolInvokeRequest = {
  toolName: DESKTOP_ERRAND_TOOL_NAME,
  args: { goal: "inspect the draft" },
  agentId: "assistant",
  sessionId: "session",
  turnId: "turn",
  toolRunId: "tool-run",
};
const config: ToolPolicyConfig = {
  tools: { approvalMode: "approve_risky", allow: ["*"], deny: [] },
  agents: {},
  sandbox: {
    writeJailRoots: [],
    readOnlyRoots: [],
    networkAllowlist: [],
    riskyShellPatterns: [],
    requireApprovalForRiskyShell: true,
  },
};
const storage = {} as AsyncStorage;

describe("desktop.errand policy executor", () => {
  it("requires the trusted Gateway hook and passes the canonical run through unchanged", async () => {
    await expect(executeTool(request, config, storage, {})).rejects.toThrow(/native host/i);
    const runDesktopErrand = vi.fn(async () => ({ status: "completed", steps: 1 }));
    await expect(executeTool(request, config, storage, { runDesktopErrand })).resolves.toMatchObject({
      status: "completed",
      steps: 1,
    });
    expect(runDesktopErrand).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("registers the entry point for Chat with in-errand approvals and a goal-only contract", () => {
    expect(createDefaultToolRegistry().get(DESKTOP_ERRAND_TOOL_NAME)).toMatchObject({
      recommendedContexts: ["chat"],
      requiresApproval: false,
      codeModeAllowed: false,
      argSchema: { required: ["goal"], additionalProperties: false },
    });
  });
});
