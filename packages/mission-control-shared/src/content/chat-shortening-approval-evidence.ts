import type { ApprovalRequest } from "@goatcitadel/contracts";
import type { ApprovalEvidenceModel, ApprovalTargetEntry } from "./approval-generic-evidence.js";

const REVIEWS = new Map<unknown, { entries: ApprovalTargetEntry[]; consequence: string }>([
  [
    "force",
    {
      entries: [
        { label: "What it allows", value: "One more try at shortening the older messages in this conversation" },
        { label: "When", value: "With your next message there" },
      ],
      consequence:
        "Approving allows this one try. No message is deleted: the model gets a summary of the older ones, and you " +
        "still see all of them. Denying leaves shortening paused.",
    },
  ],
  [
    "repair",
    {
      entries: [
        {
          label: "What it allows",
          value: "Setting aside the damaged record of earlier shortening in this conversation",
        },
      ],
      consequence:
        "Approving sets the damaged record aside once. It is kept but no longer used, and no message is deleted. " +
        "Shortening stays paused until a second approval allows another try. Denying changes nothing.",
    },
  ],
]);

/**
 * A recovery of paused shortening, as the Gateway bound it: its payload and its link must name the same conversation
 * and the same action. Anything else has nothing exact to approve.
 */
export function chatShorteningApprovalEvidence(approval: ApprovalRequest): ApprovalEvidenceModel | null {
  const { payload, linkage } = approval;
  const review = REVIEWS.get(payload?.actionKind);
  if (
    !review ||
    payload.schemaVersion !== "chat_compaction_breaker_approval.v1" ||
    !linkage?.sessionId ||
    payload.sessionId !== linkage.sessionId ||
    linkage.actionType !== `chat_compaction_breaker_${String(payload.actionKind)}`
  ) {
    return null;
  }
  return {
    targets: review.entries.map((entry) => `${entry.label}: ${entry.value}`),
    targetEntries: review.entries.map((entry) => ({ ...entry })),
    commands: [],
    changes: [],
    supporting: [],
    consequence: review.consequence,
  };
}
