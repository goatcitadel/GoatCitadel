import type { RealtimeEvent } from "@goatcitadel/mission-control-shared/api/shell-client";
import { fetchChatSessions } from "@goatcitadel/mission-control-shared/api/chat";
import { showBrowserNotification } from "../../app/browser-notification";

/** The updates a chat publishes when a turn settles. Undo, branch and timer updates name older turns. */
const TURN_SETTLED_TYPES = new Set([
  "chat_thread_turn_appended",
  "chat_thread_turn_retried",
  "chat_thread_turn_edited",
  "chat_thread_approval_materialized",
  "chat_thread_delegation_approval_materialized",
]);
const MAX_REMEMBERED_TURNS = 200;

/** The turn a chat update settled, or null for any other event. It may still be waiting or have failed. */
function settledTurn(event: RealtimeEvent): { sessionId: string; turnId: string } | null {
  if (event.eventType !== "chat_thread_updated") return null;
  const { type, sessionId, turnId } = event.payload;
  if (typeof type !== "string" || !TURN_SETTLED_TYPES.has(type)) return null;
  return typeof sessionId === "string" && typeof turnId === "string" ? { sessionId, turnId } : null;
}

/**
 * Tells the operator that a reply finished. The event says only that a turn settled, so the conversation is read
 * once: it gives the title and shows whether the turn completed. Hidden conversations, channel conversations (their
 * replies go to the channel) and those of another workspace are not returned by that read, so they stay quiet.
 */
export function createReplyFinishedNotifier({ navigate }: { navigate: (path: string) => void }) {
  const notified = new Set<string>();
  return {
    async deliver(
      event: RealtimeEvent,
      workspaceId: string,
      mayNotify: () => boolean,
      isCurrentWorkspace: () => boolean,
    ): Promise<void> {
      const turn = settledTurn(event);
      if (!turn || !isCurrentWorkspace()) return;
      const { sessionId, turnId } = turn;
      if (notified.has(turnId)) return;
      let session;
      try {
        const page = await fetchChatSessions({
          sessionId,
          workspaceId,
          scope: "mission",
          view: "active",
          limit: 1,
          includeActivity: true,
        });
        session = page.items.find((item) => item.sessionId === sessionId);
      } catch {
        return; // A convenience: the conversation list still shows the reply.
      }
      const latest = session?.activity?.latestTurn;
      if (!session || latest?.turnId !== turnId) return;
      if (latest.status !== "completed" && latest.status !== "partial") return;
      if (notified.has(turnId) || !isCurrentWorkspace() || !mayNotify()) return;
      if (notified.size >= MAX_REMEMBERED_TURNS) notified.clear();
      notified.add(turnId);
      showBrowserNotification(session.title || "Untitled conversation", "info", {
        title: "Reply finished",
        tag: `reply:${turnId}`,
        onClick: () => {
          window.focus();
          if (isCurrentWorkspace()) navigate(`/chat?sessionId=${encodeURIComponent(sessionId)}`);
        },
      });
    },
  };
}
