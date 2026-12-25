import type { ApprovalRequest } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

/** One approval by id; a workspace-scoped read answers not found for another workspace's approval. */
export async function fetchApproval(
  approvalId: string,
  options: { workspaceId?: string; signal?: AbortSignal } = {},
): Promise<ApprovalRequest> {
  const query = options.workspaceId?.trim() ? `?workspaceId=${encodeURIComponent(options.workspaceId.trim())}` : "";
  return request<ApprovalRequest>(
    `/api/v1/approvals/${encodeURIComponent(approvalId)}${query}`,
    options.signal ? { signal: options.signal } : undefined,
  );
}
