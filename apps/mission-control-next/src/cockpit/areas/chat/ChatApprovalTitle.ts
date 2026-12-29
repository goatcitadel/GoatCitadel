import type { ApprovalRequest } from "@goatcitadel/contracts";
import { presentApprovalAction } from "./chat-vocabulary";

/** Use the same action name on the conversation and on the owner record opened from it. */
export function approvalTitle(
  approval: ApprovalRequest | undefined,
  toolName?: string | null,
  kind?: string | null,
): string {
  const tool = approval?.linkage?.toolName ?? toolName;
  const action = approval?.kind ?? kind;
  if (action === "docs.search") return "Search workspace documents?";
  if (action === "memory.search") return "Search memory?";
  return presentApprovalAction(tool, action);
}
