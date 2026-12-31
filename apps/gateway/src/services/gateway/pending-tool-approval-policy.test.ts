import type { ToolPolicyActorContext } from "@goatcitadel/contracts";
import { createSqliteAsyncStorage } from "@goatcitadel/storage";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "../migrated-storage.test-support.js";
import { refreshApprovedPendingToolPolicyContext } from "./pending-tool-approval-policy.js";

const storages = new TempMigratedStorages();
beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);
afterEach(() => storages.cleanup());

const refreshedPolicy: ToolPolicyActorContext = {
  operatorId: "operator-1",
  workspaceId: "workspace-1",
  sessionId: "session-1",
  permissionProfileId: "ask",
};

/** Saves one tool call that waits for the operator's yes, approves it, and returns what would run. */
async function approvePendingPage(policyContext: Record<string, unknown>) {
  const storage = storages.open();
  const approval = storage.approvals.create({
    kind: "tool.invoke",
    riskLevel: "caution",
    payload: { toolName: "browser.navigate" },
    preview: { title: "Open a page" },
  });
  storage.pendingApprovalActions.upsertPending({
    approvalId: approval.approvalId,
    actionType: "tool.invoke",
    request: {
      toolName: "browser.navigate",
      args: { url: "https://example.com/" },
      agentId: "assistant",
      sessionId: "session-1",
      workspaceId: "workspace-1",
      policyContext,
    },
  });
  const resolveToolPolicyContext = vi.fn(async () => refreshedPolicy);
  const resolveScheduledPolicy = vi.fn(async () => refreshedPolicy);
  await refreshApprovedPendingToolPolicyContext(approval.approvalId, {
    storage: createSqliteAsyncStorage(storage),
    defaultWorkspaceId: "default",
    resolveToolPolicyContext,
    resolveScheduledPolicy,
  });
  return {
    policyContext: storage.pendingApprovalActions.find(approval.approvalId)?.request.policyContext,
    resolveToolPolicyContext,
    resolveScheduledPolicy,
  };
}

describe("refreshApprovedPendingToolPolicyContext", () => {
  it.each([false, true])("keeps the message's web access choice (%s) when its approval arrives", async (choice) => {
    const refreshed = await approvePendingPage({
      operatorId: "operator-1",
      permissionProfileId: "ask",
      fullWebAccess: choice,
    });

    expect(refreshed.resolveToolPolicyContext).toHaveBeenCalledTimes(1);
    expect(refreshed.policyContext).toEqual({ ...refreshedPolicy, fullWebAccess: choice });
  });

  it("keeps the choice when the approval belongs to scheduled work", async () => {
    const refreshed = await approvePendingPage({
      operatorId: "operator-1",
      permissionProfileId: "scheduled-intersection:schedule-1",
      fullWebAccess: false,
    });

    expect(refreshed.resolveScheduledPolicy).toHaveBeenCalledTimes(1);
    expect(refreshed.resolveToolPolicyContext).not.toHaveBeenCalled();
    expect(refreshed.policyContext).toEqual({ ...refreshedPolicy, fullWebAccess: false });
  });

  it.each(["ask", "scheduled-intersection:schedule-1"])(
    "keeps the agent's tool limits when an approval under %s arrives",
    async (permissionProfileId) => {
      const agentCeiling = { version: 1, layers: [{ source: "agent:qa@5", deny: ["browser.*"] }] };
      const refreshed = await approvePendingPage({ operatorId: "operator-1", permissionProfileId, agentCeiling });

      expect(refreshed.policyContext).toEqual({ ...refreshedPolicy, agentCeiling });
    },
  );

  it("keeps tool limits it can't read, so the policy engine still refuses", async () => {
    const refreshed = await approvePendingPage({
      operatorId: "operator-1",
      permissionProfileId: "ask",
      agentCeiling: null,
    });

    expect(refreshed.policyContext).toEqual({ ...refreshedPolicy, agentCeiling: null });
  });

  it("adds no web access choice to a call that was asked without one", async () => {
    const refreshed = await approvePendingPage({ operatorId: "operator-1", permissionProfileId: "ask" });

    expect(refreshed.policyContext).toEqual(refreshedPolicy);
  });
});
