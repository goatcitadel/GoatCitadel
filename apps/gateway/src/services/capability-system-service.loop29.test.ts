import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { CapabilitySystemService } from "./capability-system-service.js";

describe("CapabilitySystemService loop 29 approval queue behavior", () => {
  it("marks expired durable approvals stale while preserving inline fallback details", async () => {
    const expiredApproval: ApprovalRequest = {
      approvalId: "approval-expired",
      kind: "tool.invoke",
      riskLevel: "danger",
      status: "pending",
      payload: {},
      preview: {
        toolName: "shell.exec",
        description: "Run a risky command.",
        reason: "The command needs operator approval.",
      },
      linkage: { sessionId: "session-expired", toolName: "shell.exec" },
      createdAt: "2026-05-01T00:00:00.000Z",
      expiresAt: "2000-01-01T00:00:00.000Z",
      explanationStatus: "not_requested",
    };
    const approvals = {
      get: vi.fn((approvalId: string) => {
        if (approvalId === expiredApproval.approvalId) {
          return expiredApproval;
        }
        throw new Error(`Missing approval ${approvalId}`);
      }),
    };
    const chatInlineApprovals = {
      listBySession: vi.fn(() => [
        {
          approvalId: expiredApproval.approvalId,
          sessionId: "session-expired",
          turnId: "turn-expired",
          status: "pending",
          kind: undefined,
          createdAt: "2026-05-01T00:00:01.000Z",
          expiresAt: undefined,
          details: {
            description: "Inline fallback description should lose to approval preview.",
          },
        },
      ]),
    };
    const service = new CapabilitySystemService({
      rootDir: "F:/tmp/goatcitadel-capability-loop29",
      runtimeConfig: {
        candidateRoot: "./data/capability-candidates",
        codeModeArtifactRoot: "./data/code-mode-artifacts",
        tempRoot: "./data/code-mode-temp",
        codeModeSandbox: {
          mode: "best_effort_host",
          required: true,
          bestEffortHostEnabled: false,
        },
      },
      storage: {
        approvals,
        chatInlineApprovals,
      } as never,
      readFeatureFlags: async () => ({ codeModeV1Enabled: true }),
      listToolCatalog: () => [],
      listSwitchedOffToolNames: () => new Set(),
      listLoadedSkills: () => [],
      readSkillStates: async () => new Map(),
      invokeTool: vi.fn(),
      createApproval: vi.fn(),
      resolveApproval: vi.fn(),
      publishRealtime: vi.fn(async () => undefined),
      readPolicySnapshot: async () => ({}),
    });

    expect(await service.listChatPendingApprovals("session-expired")).toEqual([
      expect.objectContaining({
        approvalId: "approval-expired",
        kind: "tool.invoke",
        toolName: "shell.exec",
        reason: "Inline fallback description should lose to approval preview.",
        riskLevel: "danger",
        expiresAt: "2000-01-01T00:00:00.000Z",
        stale: true,
        staleReason: "expired",
      }),
    ]);
  });

  it("says which pending approvals can be remembered", async () => {
    const remembered: ApprovalRequest = {
      approvalId: "approval-page",
      kind: "http.get",
      riskLevel: "safe",
      status: "pending",
      payload: {},
      preview: { toolName: "http.get", rememberFacts: { floors: [], hosts: ["docs.example.com"] } },
      linkage: {
        actionType: "tool.invoke",
        toolName: "http.get",
        sessionId: "session-1",
        workspaceId: "default",
        turnId: "turn-1",
      },
      createdAt: "2026-12-07T00:00:00.000Z",
      explanationStatus: "not_requested",
    };
    const records: ApprovalRequest[] = [
      remembered,
      {
        ...remembered,
        approvalId: "approval-shell",
        kind: "shell.exec",
        riskLevel: "danger",
        preview: { toolName: "shell.exec", rememberFacts: { floors: [] } },
        linkage: { ...remembered.linkage, toolName: "shell.exec" },
      },
      {
        ...remembered,
        // Google reads are only ever allowed for a set time, which the once/chat/workspace prompt cannot ask for.
        approvalId: "approval-calendar",
        kind: "calendar.list",
        preview: { toolName: "calendar.list", googleReadSignInBound: true, rememberFacts: { floors: [] } },
        linkage: { ...remembered.linkage, toolName: "calendar.list" },
      },
      { ...remembered, approvalId: "approval-decided", status: "approved" },
    ];
    const service = new CapabilitySystemService({
      rootDir: "F:/tmp/goatcitadel-capability-loop29",
      runtimeConfig: {
        candidateRoot: "./data/capability-candidates",
        codeModeArtifactRoot: "./data/code-mode-artifacts",
        tempRoot: "./data/code-mode-temp",
        codeModeSandbox: { mode: "best_effort_host", required: true, bestEffortHostEnabled: false },
      },
      storage: {
        approvals: {
          get: (approvalId: string) => {
            const record = records.find((item) => item.approvalId === approvalId);
            if (!record) throw new Error("Missing approval");
            return record;
          },
        },
        chatInlineApprovals: {
          listBySession: () =>
            [...records.map((item) => item.approvalId), "approval-missing"].map((approvalId, index) => ({
              approvalId,
              sessionId: "session-1",
              turnId: "turn-1",
              status: "pending",
              createdAt: `2026-12-07T00:00:0${index}.000Z`,
            })),
        },
      } as never,
      readFeatureFlags: async () => ({ codeModeV1Enabled: true }),
      listToolCatalog: () => [],
      listSwitchedOffToolNames: () => new Set(),
      listLoadedSkills: () => [],
      readSkillStates: async () => new Map(),
      invokeTool: vi.fn(),
      createApproval: vi.fn(),
      resolveApproval: vi.fn(),
      publishRealtime: vi.fn(async () => undefined),
      readPolicySnapshot: async () => ({}),
    });

    const queue = await service.listChatPendingApprovals("session-1");
    expect(queue.map((item) => [item.approvalId, item.rememberable])).toEqual([
      ["approval-page", true],
      ["approval-shell", false],
      ["approval-calendar", false],
      ["approval-decided", false],
      ["approval-missing", false],
    ]);
  });
});
