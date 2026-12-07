import type {
  TriggerCreateInput,
  TriggerCreateResponse,
  TriggerGmailRebindInput,
  TriggerManagementResponse,
  TriggerPublicDelivery,
  TriggerPublicRecord,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const url = (workspaceId: string, triggerId?: string) =>
  `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/triggers${triggerId ? "/" + encodeURIComponent(triggerId) : ""}`;

export function fetchTriggers(workspaceId: string, signal?: AbortSignal) {
  return request<TriggerManagementResponse>(url(workspaceId), { signal });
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
