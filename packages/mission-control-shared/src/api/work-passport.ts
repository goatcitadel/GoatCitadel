import type {
  ChatTurnWorkPassportResponse,
  WorkPassportBaselineResponse,
  WorkPassportBaselineUpdateInput,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

export function fetchWorkPassportBaseline(workspaceId: string): Promise<WorkPassportBaselineResponse> {
  const params = new URLSearchParams({ workspaceId });
  return request(`/api/v1/work-passport/baseline?${params.toString()}`);
}

export function updateWorkPassportBaseline(
  input: WorkPassportBaselineUpdateInput,
): Promise<WorkPassportBaselineResponse> {
  return request("/api/v1/work-passport/baseline", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** What was recorded with one reply about the person's fields. It never changes once the reply was started. */
export function fetchChatTurnWorkPassport(
  sessionId: string,
  turnId: string,
  workspaceId: string,
): Promise<ChatTurnWorkPassportResponse> {
  const params = new URLSearchParams({ workspaceId });
  return request(
    `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/work-passport?${params.toString()}`,
  );
}
