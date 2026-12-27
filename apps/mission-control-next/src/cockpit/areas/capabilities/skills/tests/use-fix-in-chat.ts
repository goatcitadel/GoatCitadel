import { useRef } from "react";
import { createChatSession } from "@goatcitadel/mission-control-shared/api/client";
import { gatewayLocalStorage } from "@goatcitadel/mission-control-shared/api/gateway-transport";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useCockpitRoute } from "../../../../app/use-cockpit-route";
import { conversationTitle, describeFixRequest } from "./skill-test-words";

/** Opens a new conversation that has the message about a failed test in its message box, not sent yet. */
export function useFixInChat(skillName: string) {
  const { activeCitadelId: citadelId, activeWorkspaceId: workspaceId } = useUiPreferences();
  const { navigate } = useCockpitRoute();
  const { current } = useProjectAccess(workspaceId);
  // Kept when the person stays here after all, so that asking again doesn't leave a second conversation behind.
  const conversation = useRef<string>(undefined);
  return async (request: string, missing: readonly string[]): Promise<void> => {
    if (!conversation.current) {
      const session = await createChatSession(
        {
          workspaceId,
          citadelId,
          mode: "chat",
          origin: "operator",
          title: conversationTitle(skillName),
          tags: ["skill-test"],
        },
        { originSurface: "chat" },
      );
      if (session.workspaceId !== workspaceId) {
        throw new Error("The new conversation isn't in this workspace. Try again.");
      }
      conversation.current = session.sessionId;
    }
    const sessionId = conversation.current;
    // Only Chat needs its core, so this page doesn't load it before the person asks for this.
    const { createDraftStorageKey, MAX_HYDRATED_MESSAGE_CHARS } = await import("@goatcitadel/threaded-surface-core");
    // Chat drops a longer one and opens empty.
    const message = describeFixRequest({ skillName, request, missing }, MAX_HYDRATED_MESSAGE_CHARS);
    gatewayLocalStorage().setItem(createDraftStorageKey(workspaceId, sessionId), message);
    if (current()) navigate(`/chat?${new URLSearchParams({ sessionId })}`);
  };
}
