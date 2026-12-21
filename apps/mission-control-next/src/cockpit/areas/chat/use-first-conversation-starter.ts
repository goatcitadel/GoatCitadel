import { useEffect, useRef } from "react";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import {
  chatSessionCreationKey,
  readChatSessionCreation,
  type ChatSessionCreation,
} from "@goatcitadel/mission-control-shared/state/chat-session-creation";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import type { MissionThreadedRenderSurfaceInput } from "@goatcitadel/threaded-surface-core";

/** A starter belongs only to the conversation created by its own reviewed New action. */
export function useFirstConversationStarter(input: MissionThreadedRenderSurfaceInput) {
  const { activeWorkspaceId, activeCitadelId } = useUiPreferences();
  const workspaceId = activeWorkspaceId ?? "default";
  const { sessionRail: rail, activeSessionSurfaceProps: active } = input;
  const pending = useRef<{ attempt: ChatSessionCreation; citadel?: string; prompt: string } | null>(null);

  useEffect(() => {
    const request = pending.current;
    if (!request) return;
    const { attempt, prompt } = request;
    const key = chatSessionCreationKey(getGatewayApiBaseUrl(), workspaceId);
    if (
      activeCitadelId !== request.citadel ||
      readChatSessionCreation(key) !== attempt ||
      input.hostStatus?.error ||
      (rail.selectedSessionId && rail.selectedSessionId !== attempt.sessionId) ||
      (attempt.state !== "pending" && attempt.state !== "confirmed")
    ) {
      pending.current = null;
      return;
    }
    if (attempt.state !== "confirmed" || !rail.selectedSessionId || !active) return;
    if (active.loading || !active.draftHydrated || !active.thread) return;
    pending.current = null;
    if (
      active.workspaceId !== workspaceId ||
      active.selectedSessionId !== attempt.sessionId ||
      active.thread.sessionId !== attempt.sessionId ||
      active.thread.turns.length ||
      active.historicalReadOnly ||
      active.sending ||
      active.pendingAttachments.length ||
      active.draft ||
      active.composerRef.current?.value
    ) return;
    active.onDraftChange(prompt);
    active.composerRef.current?.focus();
  });

  return (prompt: string) => {
    if (rail.selectedSessionId || rail.creatingSession || rail.loading || input.hostStatus?.error) return;
    const key = chatSessionCreationKey(getGatewayApiBaseUrl(), workspaceId);
    const previous = readChatSessionCreation(key);
    // Manual creation reserves its attempt synchronously, before the Gateway write.
    const creation = rail.onCreateSession();
    const attempt = readChatSessionCreation(key);
    if (attempt && attempt !== previous && attempt.state === "pending") {
      pending.current = { attempt, citadel: activeCitadelId, prompt };
    }
    return creation;
  };
}
