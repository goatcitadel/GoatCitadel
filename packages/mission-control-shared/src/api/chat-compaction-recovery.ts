import type {
  ChatCompactionBreakerActionCreateRequest,
  ChatCompactionBreakerActionCreateResponse,
  ChatCompactionBreakerActionRecord,
  ChatCompactionBreakerApprovalCreateRequest,
  ChatCompactionBreakerApprovalCreateResponse,
  ChatCompactionBreakerRepairResponse,
  ChatContextCompactionPause,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

/** The longest time the Gateway gives a recovery approval, and the action made from it. */
export const COMPACTION_RECOVERY_SECONDS = 300;
/** The shortest one it accepts. */
export const COMPACTION_RECOVERY_MIN_SECONDS = 30;

// The approval is bound to its reason, so the action made from it has to carry the same words.
const REASONS: Record<ChatContextCompactionPause["actionKind"], string> = {
  force: "The owner asked for another try at shortening this conversation.",
  repair: "The owner asked to set the damaged shortening record of this conversation aside.",
};

const path = (sessionId: string) => `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/compaction-breaker`;

function boundTo(pause: ChatContextCompactionPause, expiresInSeconds: number) {
  return {
    dimensionHash: pause.dimensionHash,
    actionKind: pause.actionKind,
    expectedBreakerRevision: pause.breakerRevision,
    reason: REASONS[pause.actionKind],
    expiresInSeconds,
  } satisfies ChatCompactionBreakerApprovalCreateRequest;
}

export function requestCompactionRecoveryApproval(sessionId: string, pause: ChatContextCompactionPause) {
  return request<ChatCompactionBreakerApprovalCreateResponse>(`${path(sessionId)}/approval-requests`, {
    method: "POST",
    body: JSON.stringify(boundTo(pause, COMPACTION_RECOVERY_SECONDS)),
  });
}

/** Turns an approved recovery into its action. A retry then waits for the next message; a repair still has to be run. */
export async function startCompactionRecovery(
  sessionId: string,
  pause: ChatContextCompactionPause,
  approved: { approvalId: string; expiresInSeconds: number },
): Promise<ChatCompactionBreakerActionRecord> {
  const body = {
    ...boundTo(pause, approved.expiresInSeconds),
    approvalId: approved.approvalId,
  } satisfies ChatCompactionBreakerActionCreateRequest;
  const { action } = await request<ChatCompactionBreakerActionCreateResponse>(`${path(sessionId)}/actions`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return action;
}

export function repairCompactionRecord(sessionId: string, actionId: string) {
  return request<ChatCompactionBreakerRepairResponse>(
    `${path(sessionId)}/actions/${encodeURIComponent(actionId)}/repair`,
    { method: "POST" },
  );
}
