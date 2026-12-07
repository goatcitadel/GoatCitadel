import type {
  TriggerCreateInput,
  TriggerCreateResponse,
  TriggerGmailRebindInput,
  TriggerManagementResponse,
  TriggerPublicDelivery,
  TriggerPublicRecord,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";
import { isApiRequestError } from "./http-internal.js";

const url = (workspaceId: string, triggerId?: string) =>
  `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/triggers${triggerId ? "/" + encodeURIComponent(triggerId) : ""}`;

export interface TriggerSearchParams {
  triggerSearch?: string;
  jobSearch?: string;
}

export function fetchTriggers(workspaceId: string, search: TriggerSearchParams = {}, signal?: AbortSignal) {
  const params = new URLSearchParams();
  if (search.triggerSearch) params.set("triggerSearch", search.triggerSearch);
  if (search.jobSearch) params.set("jobSearch", search.jobSearch);
  const suffix = params.size ? "?" + params.toString() : "";
  return request<TriggerManagementResponse>(url(workspaceId) + suffix, { signal });
}

export function createTrigger(workspaceId: string, input: TriggerCreateInput) {
  return request<TriggerCreateResponse>(url(workspaceId), { method: "POST", body: JSON.stringify(input) });
}

export function setTriggerEnabled(workspaceId: string, triggerId: string, revision: number, enabled: boolean) {
  return request<TriggerPublicRecord>(url(workspaceId, triggerId), {
    method: "PATCH",
    body: JSON.stringify({ revision, enabled }),
  });
}

export function rotateTriggerSecret(workspaceId: string, triggerId: string, revision: number) {
  return request<TriggerCreateResponse>(url(workspaceId, triggerId) + "/rotate", {
    method: "POST",
    body: JSON.stringify({ revision }),
  });
}

export function rebindGmailTrigger(workspaceId: string, triggerId: string, input: TriggerGmailRebindInput) {
  return request<TriggerPublicRecord>(url(workspaceId, triggerId) + "/rebind", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function sendTriggerTest(workspaceId: string, triggerId: string, revision: number, attemptKey: string) {
  return request<TriggerPublicDelivery>(url(workspaceId, triggerId) + "/test", {
    method: "POST",
    attemptKey,
    timeoutMs: 15_000,
    body: JSON.stringify({ revision }),
  });
}

export async function fetchTriggerTestReceipt(
  workspaceId: string,
  triggerId: string,
  attemptKey: string,
): Promise<{ type: "found"; receipt: TriggerPublicDelivery } | { type: "missing" }> {
  try {
    const receipt = await request<TriggerPublicDelivery>(url(workspaceId, triggerId) + "/test-receipt", {
      headers: { "X-Idempotency-Key": attemptKey },
      cache: "no-store",
    });
    return { type: "found", receipt };
  } catch (cause) {
    if (isApiRequestError(cause) && cause.kind === "http" && cause.status === 404) return { type: "missing" };
    throw cause;
  }
}
