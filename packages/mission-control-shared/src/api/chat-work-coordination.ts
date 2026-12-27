import type { ChatWorkCoordinationResponse } from "@goatcitadel/contracts";
import { request } from "./client-core.js";

/** The other running chats that change the same files, or look up the same things, as this running chat. */
export function fetchChatWorkCoordination(sessionId: string, signal: AbortSignal) {
  return request<ChatWorkCoordinationResponse>(
    `/api/v1/chat/sessions/${encodeURIComponent(sessionId)}/work-coordination`,
    { signal },
  );
}
