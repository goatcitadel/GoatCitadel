import type { ChatPlanLimitRetryResponse } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const sessionPath = (sessionId: string) => `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}`;

export async function fetchPlanLimitRetry(sessionId: string): Promise<ChatPlanLimitRetryResponse> {
  return request<ChatPlanLimitRetryResponse>(`${sessionPath(sessionId)}/plan-limit-retry`, { cache: "no-store" });
}

export async function schedulePlanLimitRetry(sessionId: string, turnId: string): Promise<ChatPlanLimitRetryResponse> {
  return request<ChatPlanLimitRetryResponse>(
    `${sessionPath(sessionId)}/turns/${encodeURIComponent(turnId)}/plan-limit-retry`,
    { method: "POST" },
  );
}

export async function cancelPlanLimitRetry(sessionId: string): Promise<ChatPlanLimitRetryResponse> {
  return request<ChatPlanLimitRetryResponse>(`${sessionPath(sessionId)}/plan-limit-retry`, { method: "DELETE" });
}
