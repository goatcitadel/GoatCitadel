import type {
  ModelUsageDispatchReconciliation,
  ModelUsageEventListResponse,
  ModelUsageEventRecord,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const modelUsagePath = (workspaceId: string) => `/api/v1/ops/workspaces/${encodeURIComponent(workspaceId)}/model-usage`;

/** The model calls of one workspace whose outcome nobody has settled yet, newest first and however old they are. */
export async function fetchUncheckedModelCalls(workspaceId: string): Promise<ModelUsageEventListResponse> {
  return request<ModelUsageEventListResponse>(`${modelUsagePath(workspaceId)}?unreconciled=true&limit=200`);
}

/** Records what became of one call. The Gateway keeps the first answer and refuses a different one later. */
export async function recordModelCallOutcome(
  workspaceId: string,
  eventId: string,
  answer: { reconciliation: ModelUsageDispatchReconciliation; evidence: string },
): Promise<ModelUsageEventRecord> {
  return request<ModelUsageEventRecord>(`${modelUsagePath(workspaceId)}/${encodeURIComponent(eventId)}/reconcile`, {
    method: "POST",
    body: JSON.stringify(answer),
  });
}
