import type { ChatGoalRunAction, ChatGoalRunResponse, ChatGoalRunStartInput } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

const goalRuns = (sessionId: string) => `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/goal-runs`;
const ACTION_PATHS: Record<ChatGoalRunAction, string> = { pause: "pause", keep_going: "keep-going", end: "end" };

/** Pass a signal to read again after a change; without one, identical reads in flight are shared. */
export function fetchChatGoalRun(sessionId: string, signal?: AbortSignal) {
  return request<ChatGoalRunResponse>(goalRuns(sessionId), signal ? { signal } : {});
}

export function startChatGoalRun(sessionId: string, input: ChatGoalRunStartInput) {
  return request<ChatGoalRunResponse>(goalRuns(sessionId), { method: "POST", body: JSON.stringify(input) });
}

export function changeChatGoalRun(sessionId: string, goalId: string, action: ChatGoalRunAction) {
  return request<ChatGoalRunResponse>(`${goalRuns(sessionId)}/${encodeURIComponent(goalId)}/${ACTION_PATHS[action]}`, {
    method: "POST",
    body: "{}",
  });
}
