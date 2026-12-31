import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest, ToolInvokeResult } from "@goatcitadel/contracts";
import { ToolInvocationCoordinatorService } from "./tool-invocation-coordinator-service.js";

const missing = (index: number): ToolInvokeResult => ({
  outcome: "blocked",
  policyReason: `execution error: ENOENT: no such file or directory, stat 'src/${index}.ts'`,
  auditEventId: `audit-${index}`,
});
const found = (index: number): ToolInvokeResult => ({
  outcome: "executed",
  policyReason: "allowed",
  auditEventId: `audit-${index}`,
  result: { path: `src/${index}.ts`, size: 1 },
});
const refused = (index: number): ToolInvokeResult => ({
  outcome: "blocked",
  policyReason: "blocked: path is outside the workspace",
  auditEventId: `audit-${index}`,
});

async function runBatch(outcomes: Array<(index: number) => ToolInvokeResult>) {
  const coordinator = new ToolInvocationCoordinatorService({} as never);
  let index = 0;
  const invoke = vi.spyOn(coordinator, "invokeTool").mockImplementation(async () => outcomes[index]!(index++));
  const result = await coordinator.executeChatToolBatch("approval", {
    toolName: "chat.tool_batch",
    args: { steps: outcomes.map((_, step) => ({ toolName: "fs.stat", args: { path: `src/${step}.ts` } })) },
    agentId: "assistant",
    sessionId: "session",
    workspaceId: "default",
    toolRunId: "run",
  } as ToolInvokeRequest);
  return { result, calls: invoke.mock.calls.length };
}

describe("an approved plan that meets a missing file", () => {
  it("runs the other steps and hands every result back", async () => {
    const { result, calls } = await runBatch([missing, found, missing]);
    expect(calls).toBe(3);
    expect(result).toMatchObject({
      outcome: "executed",
      result: {
        complete: false,
        steps: [
          { outcome: "failed", policyReason: "ENOENT: no such file or directory, stat 'src/0.ts'" },
          { outcome: "executed" },
          { outcome: "failed" },
        ],
      },
    });
  });

  it("still hands the results back when no file exists", async () => {
    const { result, calls } = await runBatch([missing, missing]);
    expect(calls).toBe(2);
    expect(result.outcome).toBe("executed");
  });

  it("stops at a step the policy refuses", async () => {
    const { result, calls } = await runBatch([refused, found]);
    expect(calls).toBe(1);
    expect(result.outcome).toBe("blocked");
  });
});
