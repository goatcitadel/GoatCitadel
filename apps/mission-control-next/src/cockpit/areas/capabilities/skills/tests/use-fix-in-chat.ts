import { useEffect } from "react";
import { getGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { createChatSession } from "@goatcitadel/mission-control-shared/api/client";
import { gatewayLocalStorage } from "@goatcitadel/mission-control-shared/api/gateway-transport";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useCockpitRoute } from "../../../../app/use-cockpit-route";
import { conversationTitle, describeFixRequest } from "./skill-test-words";
import { useKeptState } from "./use-kept-state";

interface Kept {
  /** The button is on the page, perhaps in a panel that was shown larger since. */
  shown: boolean;
  opening: boolean;
  /** Kept when the person stays here after all, so that asking again doesn't leave a second conversation behind. */
  sessionId?: string;
  /** The conversation is ready: the button that is on the page now takes the person there. */
  ready?: string;
}

const NOTHING_KEPT: Kept = { shown: false, opening: false };

/** Opens a new conversation that has the message about a failed test in its message box, not sent yet. */
export function useFixInChat(place: string, skillName: string) {
  const { activeCitadelId: citadelId, activeWorkspaceId: workspaceId } = useUiPreferences();
  const { navigate } = useCockpitRoute();
  // The place names the person and the workspace too, so it is gone once either has changed.
  const [{ ready }, keep, read] = useKeptState(`skill-test-fix:${place}`, NOTHING_KEPT);
  useEffect(() => {
    keep(() => ({ shown: true }));
    return () => keep(({ opening }) => ({ shown: false, ...(opening ? {} : { sessionId: undefined }) }));
  }, [keep]);
  useEffect(() => {
    if (!ready) return;
    keep(() => ({ ready: undefined }));
    navigate(ready);
  }, [keep, navigate, ready]);
  const open = async (request: string, missing: readonly string[]): Promise<void> => {
    const caller = getGatewayCallerScope();
    if (!read().sessionId) {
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
      keep(() => ({ sessionId: session.sessionId }));
    }
    const { sessionId = "" } = read();
    // Only Chat needs its core, so this page doesn't load it before the person asks for this.
    const { createDraftStorageKey, MAX_HYDRATED_MESSAGE_CHARS } = await import("@goatcitadel/threaded-surface-core");
    // Chat keeps an unsent message for whoever is signed in when it is written, and that can be someone else by now.
    if (getGatewayCallerScope() !== caller) return;
    // Chat drops a longer one and opens empty.
    const message = describeFixRequest({ skillName, request, missing }, MAX_HYDRATED_MESSAGE_CHARS);
    gatewayLocalStorage().setItem(createDraftStorageKey(workspaceId, sessionId), message);
    if (read().shown) keep(() => ({ ready: `/chat?${new URLSearchParams({ sessionId })}` }));
  };
  return async (request: string, missing: readonly string[]): Promise<void> => {
    keep(() => ({ opening: true }));
    try {
      await open(request, missing);
    } finally {
      keep(({ shown }) => ({ opening: false, ...(shown ? {} : { sessionId: undefined }) }));
    }
  };
}
