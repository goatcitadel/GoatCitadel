import { Pin } from "lucide-react";
import { WindowedRecordList } from "../../ui/WindowedRecordList";
import { useThreadActivity } from "./use-thread-activity";
import { ThreadRowStatus } from "./ThreadRowStatus";
import { isNotableThreadActivity, threadActivityLabel } from "./thread-activity";
import type { ThreadActivityRecord } from "./use-thread-activity";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { TIME_UNAVAILABLE, presentTime } from "@goatcitadel/mission-control-shared/content/format";
import { TimeText } from "../../ui/TimeText";
import { ChatConversationFilters, type ChatProjectFilterOption } from "./ChatConversationFilters";
import { MessagingSection } from "./MessagingSection";
import { isChannelConversation } from "./channel-conversation-scope";
import { NewConversationButton } from "./NewConversationButton";

type RailSession = MissionThreadedSessionRailData["missionSessions"][number];

/** Where the Messaging section reads from and where a channel row leads. Without it the list shows no Messaging. */
export interface ConversationListMessaging {
  workspaceId: string;
  onOpenChannel: (connectionId: string) => void;
}

/** The project, or "Archived"; an active conversation outside a project is the default and says nothing. */
function rowContext(session: RailSession): string | null {
  return session.projectName ?? (session.lifecycleStatus === "archived" ? "Archived" : null);
}

/**
 * #500: the row's name: title, notable status, preview, project and time. The row shows one of the middle three to stay
 * short; the name keeps them all. It is set
 * explicitly so every assistive tool reads the title first instead of an unnamed button.
 */
function rowName(title: string, session: RailSession, activity: ThreadActivityRecord | undefined): string {
  return [
    title,
    session.pinned ? "Pinned" : null,
    isNotableThreadActivity(activity) && activity ? threadActivityLabel(activity) : null,
    session.lastMessagePreview,
    rowContext(session),
    presentTime(session.lastActivityAt)?.text ?? TIME_UNAVAILABLE,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The conversation list: New, search and Filter, the rows and Load more. The desktop rail and the phone Conversations
 * sheet share it; in the sheet the title row names it and holds New, targets are 44px and a choice closes the sheet.
 */
export function ConversationListPanel({
  rail,
  projectOptions,
  inSheet = false,
  onDone,
  onOpenProjects,
  messaging,
  unsentSessionId,
}: {
  rail: MissionThreadedSessionRailData;
  projectOptions?: readonly ChatProjectFilterOption[];
  inSheet?: boolean;
  onOpenProjects?: () => void;
  /** Called after a conversation is chosen or created, so the sheet can close. */
  onDone?: () => void;
  messaging?: ConversationListMessaging;
  /** The open conversation while it holds typed text or attachments: New never reuses it. */
  unsentSessionId?: string | null;
}) {
  // Messaging lists the active channel conversations, so the list leaves them out while Messaging is shown and the
  // view is Recent with no search. Messaging reads neither the Archived view nor the search, so there the list stays
  // the only way to reach a channel conversation (to find it, or to restore it).
  const listedElsewhere = Boolean(messaging) && rail.historyView === "active" && !rail.search.trim();
  const sessions = [
    ...rail.missionSessions,
    ...(rail.externalSessions ?? []).filter((session) => !(listedElsewhere && isChannelConversation(session))),
  ];
  // Status comes with the sessions list, so the rail makes no request of its own.
  const activity = useThreadActivity(sessions);
  const select: MissionThreadedSessionRailData["onSelectSession"] = (sessionId, options) => {
    if (options) rail.onSelectSession(sessionId, options);
    else rail.onSelectSession(sessionId);
    onDone?.();
  };
  const touch = inSheet ? "min-h-11" : "";
  return (
    <>
      <div className={`space-y-2.5 border-b border-line-subtle ${inSheet ? "pb-3" : "p-3"}`}>
        {inSheet ? null : (
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-fg">Conversations</h2>
            <NewConversationButton rail={rail} unsentSessionId={unsentSessionId} onDone={onDone} />
          </div>
        )}
        <ChatConversationFilters
          rail={rail}
          projectOptions={projectOptions}
          onOpenProjects={
            onOpenProjects
              ? () => {
                  onOpenProjects();
                  onDone?.();
                }
              : undefined
          }
        />
      </div>
      <nav aria-label="Conversations" className={inSheet ? "py-1" : "flex min-h-0 flex-1 flex-col overflow-hidden p-1"}>
        {sessions.length ? (
          <WindowedRecordList
            items={sessions}
            itemKey={(session) => session.sessionId}
            label="Recent conversations"
            threshold={100}
            bounded={!inSheet}
            scopeKey={JSON.stringify([
              [...new Set(sessions.map((session) => session.workspaceId))].sort(),
              rail.historyView,
              rail.selectedProjectId,
              rail.selectedFolderId,
              rail.selectedTag,
              rail.search,
            ])}
            className={inSheet ? undefined : "h-full min-h-0"}
          >
            {(session) => (
              <div>
                <button
                  type="button"
                  onClick={() => select(session.sessionId)}
                  aria-label={rowName(rail.renderSessionLabel(session.sessionId), session, activity[session.sessionId])}
                  aria-current={session.sessionId === rail.selectedSessionId ? "page" : undefined}
                  // Keep the inset edge as a second cue alongside the selection tint.
                  data-current-row=""
                  className="flex w-full items-start rounded-md p-2 text-left hover:bg-sunken aria-[current=page]:bg-accent/10"
                >
                  {/* The title has its own line. The second says one thing, the most useful one, with the time at its end. */}
                  <span className="min-w-0 flex-1">
                    <span className="block min-w-0 truncate text-sm font-medium text-fg">
                      {rail.renderSessionLabel(session.sessionId)}
                    </span>
                    <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-fg-muted">
                      {session.pinned ? (
                        <Pin role="img" aria-label="Pinned" className="size-3 shrink-0 text-accent" />
                      ) : null}
                      {isNotableThreadActivity(activity[session.sessionId]) ? (
                        <ThreadRowStatus record={activity[session.sessionId]} />
                      ) : (
                        <span className="min-w-0 truncate text-fg-secondary">
                          {session.lastMessagePreview || rowContext(session)}
                        </span>
                      )}
                      <TimeText value={session.lastActivityAt} className="ml-auto shrink-0 text-xs text-fg-muted" />
                    </span>
                  </span>
                </button>
                {session.searchHits?.map((hit) => (
                  <button
                    key={hit.messageId}
                    type="button"
                    onClick={() => select(session.sessionId, { searchHit: hit })}
                    className={`block w-full rounded-md px-2 py-1 text-left text-xs text-fg-secondary hover:bg-sunken ${touch}`}
                  >
                    <span className="line-clamp-2">{hit.excerpt}</span>
                    <span className="sr-only"> · </span>
                    <span className="mt-1 block border-t border-line-subtle pt-1 text-accent">
                      Open matching message
                    </span>
                  </button>
                ))}
              </div>
            )}
          </WindowedRecordList>
        ) : rail.loading ? (
          <p role="status" className="p-2 text-xs text-fg-muted">
            Loading conversations…
          </p>
        ) : rail.search.trim() ? (
          <div className="p-2 text-xs text-fg-muted">
            <p>No conversations match “{rail.search.trim()}”.</p>
            <button
              type="button"
              onClick={() => rail.onSearchChange("")}
              className={`mt-1 font-medium text-accent hover:underline ${touch}`}
            >
              Clear search
            </button>
          </div>
        ) : (
          <p className="p-2 text-xs text-fg-muted">No conversations in this view.</p>
        )}
      </nav>
      <div className="shrink-0 px-1">
        {rail.hasMoreSessions && rail.onLoadMoreSessions ? (
          <button
            type="button"
            disabled={rail.loadingMoreSessions}
            onClick={rail.onLoadMoreSessions}
            className={`w-full rounded-md p-2 text-xs text-fg-secondary hover:bg-sunken disabled:opacity-60 ${touch}`}
          >
            {rail.loadingMoreSessions ? "Loading…" : "Load more"}
          </button>
        ) : null}
      </div>
      {messaging ? (
        <div
          className={`border-t border-line-subtle ${inSheet ? "mt-2 pt-2" : "max-h-64 shrink-0 overflow-y-auto p-1"}`}
        >
          <MessagingSection
            workspaceId={messaging.workspaceId}
            selectedSessionId={rail.selectedSessionId ?? undefined}
            onSelectSession={(sessionId) => select(sessionId)}
            onOpenChannel={(connectionId) => {
              messaging.onOpenChannel(connectionId);
              onDone?.();
            }}
            onNavigate={onDone}
          />
        </div>
      ) : null}
    </>
  );
}
