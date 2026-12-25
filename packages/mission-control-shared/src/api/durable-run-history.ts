import type { DurableRunHistoryPage, DurableRunHistoryQuery } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

/** Apart from the other durable calls because the shell reads it at startup and nothing else there does. */
export async function fetchDurableRunHistory(
  query: DurableRunHistoryQuery,
  options?: { signal?: AbortSignal },
): Promise<DurableRunHistoryPage> {
  const params = new URLSearchParams({ workspaceId: query.workspaceId });
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  return request<DurableRunHistoryPage>(
    `/api/v1/durable/runs?${params.toString()}`,
    options?.signal ? { signal: options.signal, cache: "no-store" } : undefined,
  );
}
