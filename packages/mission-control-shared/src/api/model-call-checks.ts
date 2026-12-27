import type {
  ModelUsageDispatchReconciliation,
  ModelUsageEventListResponse,
  ModelUsageEventRecord,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const modelUsagePath = (workspaceId: string) => `/api/v1/ops/workspaces/${encodeURIComponent(workspaceId)}/model-usage`;
const readUnchecked = (workspaceId: string, part: Record<string, string>) =>
  request<ModelUsageEventListResponse>(
    `${modelUsagePath(workspaceId)}?${new URLSearchParams({ unreconciled: "true", ...part })}`,
  );

/**
 * The model calls of one workspace whose outcome nobody has settled yet, newest first and however old they are. They
 * come in parts; `nextCursor` of one part asks for the older calls after it.
 */
export async function fetchUncheckedModelCalls(
  workspaceId: string,
  cursor?: string,
): Promise<ModelUsageEventListResponse> {
  return readUnchecked(workspaceId, { limit: "50", ...(cursor ? { cursor } : {}) });
}

/** How many there are in all. The Gateway counts every one, whatever the size of the part. */
export async function fetchUncheckedModelCallCount(workspaceId: string): Promise<number> {
  return (await readUnchecked(workspaceId, { limit: "1" })).summary.uncertainDispatchCount;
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
