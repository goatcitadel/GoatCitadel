import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { buildApprovalRequestReviewEvidenceModel } from "./approval-helpers.js";

const approval = (
  actionKind: string,
  overrides: { payload?: Record<string, unknown>; linkage?: ApprovalRequest["linkage"] } = {},
): ApprovalRequest => ({
  approvalId: "approval-1",
  kind: "chat_compaction_breaker_recovery",
  riskLevel: "danger",
  status: "pending",
  payload: {
    schemaVersion: "chat_compaction_breaker_approval.v1",
    sessionId: "session-1",
    dimensionHash: "sha256:dimension",
    actionKind,
    expectedBreakerRevision: 2,
    actorHash: "sha256:actor",
    reason: "The owner asked for another try",
    approvalBindingHash: "sha256:binding",
    ...overrides.payload,
  },
  preview: { title: "Try shortening this conversation again?", expiresInSeconds: 300 },
  linkage: overrides.linkage ?? {
    sessionId: "session-1",
    workspaceId: "default",
    actionType: `chat_compaction_breaker_${actionKind}`,
  },
  createdAt: "2026-12-25T12:00:00.000Z",
  expiresAt: "2026-12-25T12:05:00.000Z",
  explanationStatus: "not_requested",
});

describe("approval to shorten a conversation again", () => {
  it("says what one more try does, so it can be approved where it was asked for", () => {
    const model = buildApprovalRequestReviewEvidenceModel(approval("force"));
    expect(model?.targetEntries).toEqual([
      { label: "What it allows", value: "One more try at shortening the older messages in this conversation" },
      { label: "When", value: "With your next message there" },
    ]);
    expect(model?.targets).toHaveLength(2);
    expect(model?.consequence).toContain("No message is deleted");
  });

  it("says that a damaged record is set aside and kept", () => {
    const model = buildApprovalRequestReviewEvidenceModel(approval("repair"));
    expect(model?.targetEntries?.[0]).toEqual({
      label: "What it allows",
      value: "Setting aside the damaged record of earlier shortening in this conversation",
    });
    expect(model?.consequence).toContain("kept");
    expect(model?.consequence).toContain("second approval");
  });

  it.each([
    ["an action this build does not know", approval("erase")],
    [
      "another payload version",
      approval("force", { payload: { schemaVersion: "chat_compaction_breaker_approval.v2" } }),
    ],
    [
      "another conversation in its link",
      approval("force", { linkage: { sessionId: "session-2", actionType: "chat_compaction_breaker_force" } }),
    ],
    [
      "another action in its link",
      approval("force", { linkage: { sessionId: "session-1", actionType: "chat_compaction_breaker_repair" } }),
    ],
  ])("offers nothing to approve for %s", (_case, request) => {
    expect(buildApprovalRequestReviewEvidenceModel(request)).toBeNull();
  });
});
