import { Pin } from "lucide-react";
import { WindowedRecordList } from "../../ui/WindowedRecordList";
import { useThreadActivity } from "./use-thread-activity";
import { ThreadRowStatus } from "./ThreadRowStatus";
import { isNotableThreadActivity, threadActivityLabel } from "./thread-activity";
import { useIsReplyUnseen } from "./unseen-replies";
import type { ThreadActivityRecord } from "./use-thread-activity";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { TIME_UNAVAILABLE, presentTime } from "@goatcitadel/mission-control-shared/content/format";
import { TimeText } from "../../ui/TimeText";
import { ChatConversationFilters, type ChatProjectFilterOption } from "./ChatConversationFilters";
import { MessagingSection } from "./MessagingSection";
import { isChannelConversation } from "./channel-conversation-scope";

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
function rowName(
  title: string,
  session: RailSession,
  activity: ThreadActivityRecord | undefined,
  newReply: boolean,
): string {
  return [
    title,
    newReply ? "New reply" : null,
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
 * The sidebar and Conversations sheet share search, filters, conversation rows and Load more.
 * Sheet targets are 44px and a choice closes the sheet.
 */
export function ConversationListPanel({
  rail,
  projectOptions,
  inSheet = false,
  onDone,
  onOpenProjects,
  onRetryHistory,
  messaging,
  shownSessionId = rail.selectedSessionId,
}: {
  rail: MissionThreadedSessionRailData;
  projectOptions?: readonly ChatProjectFilterOption[];
  inSheet?: boolean;
  onOpenProjects?: () => void;
  onRetryHistory?: () => void;
  /** Called after a conversation is chosen or created, so the sheet can close. */
  onDone?: () => void;
  messaging?: ConversationListMessaging;
  /** The conversation on screen: null while something else covers the selected one. */
  shownSessionId?: string | null;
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
  const isReplyUnseen = useIsReplyUnseen();
  // The conversation on screen is being read, so it is never marked.
  const hasNewReply = (session: RailSession) => session.sessionId !== shownSessionId && isReplyUnseen(session);
  const select: MissionThreadedSessionRailData["onSelectSession"] = (sessionId, options) => {
    if (options) rail.onSelectSession(sessionId, options);
    else rail.onSelectSession(sessionId);
    onDone?.();
  };
  const touch = inSheet ? "min-h-11" : "";
  return (
    <>
      <div className={inSheet ? "border-t border-line-subtle pt-1" : "mb-1 shrink-0 border-t border-line-subtle pt-1"}>
        <ChatConversationFilters
          rail={rail}
          sidebar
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
      {rail.historyUnavailable && !rail.loading ? (
        <div className="shrink-0 px-2 py-1 text-xs text-fg-secondary">
          <p>
            {sessions.length
              ? "Couldn’t refresh conversations. This list may be out of date."
              : "Couldn’t load conversations."}
          </p>
          {onRetryHistory ? (
            <button
              type="button"
              className={`min-h-8 font-medium text-accent hover:underline ${touch}`}
              onClick={onRetryHistory}
            >
              Retry loading conversations
            </button>
          ) : null}
        </div>
      ) : null}
      <nav
        aria-label="Conversations"
        aria-busy={rail.loading || rail.loadingMoreSessions}
        className={
          inSheet
            ? "max-h-48 overflow-y-auto py-1 [scrollbar-width:thin] [&_[data-record-key]]:pb-0.5"
            : "flex min-h-28 flex-1 flex-col overflow-hidden"
        }
      >
        {sessions.length ? (
          <WindowedRecordList
            items={sessions}
            itemKey={(session) => session.sessionId}
            label={rail.historyView === "archived" ? "Archived conversations" : "Recent conversations"}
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
            className={inSheet ? undefined : "h-full min-h-0 [scrollbar-width:thin] [&_[data-record-key]]:pb-0.5"}
          >
            {(session) => (
              <div>
                <button
                  type="button"
                  onClick={() => select(session.sessionId)}
                  title={rail.renderSessionLabel(session.sessionId)}
                  aria-label={rowName(
                    rail.renderSessionLabel(session.sessionId),
                    session,
                    activity[session.sessionId],
                    hasNewReply(session),
                  )}
                  aria-current={session.sessionId === rail.selectedSessionId ? "page" : undefined}
                  // Keep the inset edge as a second cue alongside the selection tint.
                  data-current-row=""
                  className={`flex w-full rounded-md px-2 text-left aria-[current=page]:bg-accent/15 ${inSheet ? "min-h-11 items-center py-2 hover:bg-raised" : "py-1.5 hover:bg-raised"}`}
                >
                  {/* Keep quiet rows on one line. A preview, project or live state gets its own line. */}
                  <span
                    className={`min-w-0 flex-1 ${!session.lastMessagePreview && !rowContext(session) && !session.pinned && !hasNewReply(session) && !isNotableThreadActivity(activity[session.sessionId]) ? "flex items-center justify-between gap-2" : ""}`}
                  >
                    <span
                      className={`block min-w-0 truncate text-sm text-fg ${hasNewReply(session) ? "font-semibold" : "font-medium"}`}
                    >
                      {rail.renderSessionLabel(session.sessionId)}
                    </span>
                    <span className="mt-0.5 flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-fg-muted">
                      {session.pinned ? (
                        <Pin role="img" aria-label="Pinned" className="size-3 shrink-0 text-accent" />
                      ) : null}
                      {isNotableThreadActivity(activity[session.sessionId]) ? (
                        <ThreadRowStatus record={activity[session.sessionId]} />
                      ) : hasNewReply(session) ? (
                        <span className="flex min-w-0 items-center gap-1.5 text-accent">
                          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
                          <span className="truncate">New reply</span>
                        </span>
                      ) : (
                        <span className="min-w-0 truncate text-fg-secondary">
                          {session.lastMessagePreview || rowContext(session)}
                        </span>
                      )}
                      <TimeText value={session.lastActivityAt} className="ml-auto shrink-0 text-xs text-fg-secondary" />
                    </span>
                  </span>
                </button>
                {session.searchHits?.map((hit) => (
                  <button
                    key={hit.messageId}
                    type="button"
                    onClick={() => select(session.sessionId, { searchHit: hit })}
                    className={`block w-full wrap-anywhere rounded-md px-2 py-1 text-left text-xs text-fg-secondary hover:bg-raised ${touch}`}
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
        ) : rail.historyUnavailable ? null : rail.search.trim() ? (
          <div className="p-2 text-xs text-fg-muted">
            <p className="line-clamp-2 wrap-anywhere">No conversations match “{rail.search.trim()}”.</p>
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
            className={`w-full rounded-md p-2 text-xs text-fg-secondary hover:bg-raised disabled:opacity-60 ${touch}`}
          >
            {rail.loadingMoreSessions ? "Loading…" : "Load more"}
          </button>
        ) : null}
      </div>
      {messaging ? (
        <div
          className={`border-t border-line-subtle ${inSheet ? "mt-2 pt-2" : "max-h-44 shrink-0 overflow-y-auto pt-1 [scrollbar-width:thin] [&_button:hover]:bg-raised"}`}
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
