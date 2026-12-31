import {
  getGatewayCallerScopeRevision,
  subscribeGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { fetchAgents } from "@goatcitadel/mission-control-shared/api/client";
import type { ChatThreadNotice } from "@goatcitadel/mission-control-shared/components/chat/ChatThreadPrimitives";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useChatControllerCoordination } from "./useChatControllerCoordination";
import { useChatPresetCatalogState } from "./useChatPresetCatalogState";

type Input = {
  workspaceId: string;
  sessionId: string | null;
  coordination: Pick<ReturnType<typeof useChatControllerCoordination>, "pushLocalNoticeRef">;
  presetCatalog: Pick<ReturnType<typeof useChatPresetCatalogState>, "setActiveAgents" | "setPresetProfiles">;
};

const noticeLimit = 12;
function createNotice(content: string, tone: ChatThreadNotice["tone"]): ChatThreadNotice {
  return {
    id: `notice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    content,
    tone,
    timestamp: new Date().toISOString(),
  };
}

/** Publishes notices and loads the preset catalog at the existing lifecycle position. */
export function useChatNoticesAndPresetRefresh({ workspaceId, sessionId, coordination, presetCatalog }: Input) {
  const { setActiveAgents } = presetCatalog;
  const { setPresetProfiles } = presetCatalog;
  const [transient, setLocalNotices] = useState<ChatThreadNotice[]>([]);
  const callerRevision = useSyncExternalStore(subscribeGatewayCallerScope, getGatewayCallerScopeRevision, () => 0);
  const { token, current } = useProjectAccess(JSON.stringify([workspaceId, callerRevision]));
  const owner = useMemo(() => sessionId ?? Symbol("new conversation"), [sessionId]);
  // An unsent message may be the only copy. Keep it in memory for its own Chat
  // while the operator moves between conversations, never in the outbound queue.
  const [retained, setRetained] = useState<{ token: object; owner: string | symbol; notice: ChatThreadNotice }[]>([]);
  useEffect(() => {
    setRetained((items) => (items.length ? items.filter((item) => item.token === token) : items));
  }, [token]);
  const retainUnconfirmed = useCallback(
    (text: string) => {
      if (!current() || callerRevision !== getGatewayCallerScopeRevision() || !text.trim()) return;
      const notice = createNotice(`Check Chat and the queue before resending “${text}”`, "warning");
      setRetained((items) =>
        [
          { token, owner, notice },
          ...items.filter(
            (item) => item.token === token && (item.owner !== owner || item.notice.content !== notice.content),
          ),
        ].slice(0, noticeLimit),
      );
    },
    [callerRevision, current, owner, token],
  );
  const localNotices = useMemo(
    () => [
      ...retained.filter((item) => item.token === token && item.owner === owner).map((item) => item.notice),
      ...transient,
    ],
    [owner, retained, token, transient],
  );

  const pushLocalNotice = useCallback(
    (content: string, tone: ChatThreadNotice["tone"] = "neutral", publicationCurrent: () => boolean = () => true) => {
      const notice = createNotice(content, tone);
      setLocalNotices((items) => (publicationCurrent() ? [notice, ...items].slice(0, noticeLimit) : items));
    },
    [setLocalNotices],
  );

  useEffect(() => {
    coordination.pushLocalNoticeRef.current = pushLocalNotice;
  }, [pushLocalNotice, coordination.pushLocalNoticeRef]);

  const profileRead = useRef(0);
  const loadAgentProfiles = useCallback(async () => {
    const read = ++profileRead.current;
    await fetchAgents("active", 500).then((response) => {
      if (read !== profileRead.current) {
        return;
      }
      setActiveAgents(response.items);
      setPresetProfiles(
        response.items
          .filter((item) => item.presetDefaults?.presetLabel)
          .map((item) => ({
            agentId: item.agentId,
            label: item.presetDefaults?.presetLabel ?? item.name,
            summary: item.presetDefaults?.presetSummary,
            routeHint: item.presetDefaults?.routeHint,
            preferredProviderId: item.presetDefaults?.preferredProviderId,
            preferredModel: item.presetDefaults?.preferredModel,
            toolsPosture: item.presetDefaults?.toolsPosture,
            knowledgeAttachmentIds: item.presetDefaults?.knowledgeAttachmentIds,
            promptFraming: item.presetDefaults?.promptFraming,
          })),
      );
    });
  }, [setActiveAgents, setPresetProfiles]);
  useEffect(() => {
    const firstRead = loadAgentProfiles();
    const read = profileRead.current;
    firstRead.catch(() => {
      if (read !== profileRead.current) return;
      setActiveAgents([]);
      setPresetProfiles([]);
    });
    return () => {
      profileRead.current += 1;
    };
  }, [loadAgentProfiles, setActiveAgents, setPresetProfiles]);
  // Keeps the last profiles when this read fails. The Gateway checks the chosen one either way.
  const readAgentProfiles = useCallback(async () => {
    try {
      await loadAgentProfiles();
    } catch {
      pushLocalNotice("The agent profiles couldn't be refreshed. Reload this page before you try again.", "warning");
    }
  }, [loadAgentProfiles, pushLocalNotice]);

  return { pushLocalNotice, localNotices, setLocalNotices, retainUnconfirmed, readAgentProfiles };
}
