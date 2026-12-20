import type { ChatHistoryContinuationCursor, ChatMode, ChatSessionSearchHitRecord } from "@goatcitadel/contracts";
import {
  fetchChatHistoryContinuation,
  fetchChatHistoryWindow,
  fetchChatSessions,
  fetchChatSessionSearch,
  fetchChatThread,
  type ChatSessionsResponse,
} from "@goatcitadel/mission-control-shared/api/client";
import {
  projectChatSessionSearch,
  reconcileSidebarSessions,
  sidebarMembershipIncomplete,
  type ChatSessionDataInput,
  type ChatHistoryView,
} from "./chat-session-data-bootstrap";
import { historicalWindowIdentityMismatch, isHistoricalContinuationValid } from "./chat-session-history-projection.js";

export { mergeHistoricalContinuation } from "./chat-session-history-projection.js";
export { appendSidebarSessions } from "./chat-session-data-bootstrap";

export async function reconcilePendingHistory(
  sessionId: string,
  signal: AbortSignal,
  current: () => boolean,
  version: ChatSessionDataInput["messageMutationVersionRef"],
  apply: ChatSessionDataInput["applyFetchedThreadRef"],
) {
  // A live chunk can invalidate a successful read. Retry once with a fresh
  // version, then show the existing recovery action instead of polling a stream.
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    const atStart = version.current;
    const full = await fetchChatThread(sessionId, { signal });
    if (!current()) return;
    if (full.sessionId !== sessionId || full.historyPending) throw new Error("Incomplete conversation history.");
    if (apply.current(full, atStart)) return;
  }
  if (current()) throw new Error("Conversation changed while loading older messages.");
}

export async function readHistoricalWindow({
  workspaceId,
  sessionId,
  messageId,
  sequence,
}: ChatSessionSearchHitRecord) {
  const request = { workspaceId, sessionId, messageId, sequence };
  const window = await fetchChatHistoryWindow(request);
  if (historicalWindowIdentityMismatch(window, workspaceId, sessionId, request)) {
    throw new Error("Historical response identity did not match the selected search result");
  }
  return window;
}

export async function readHistoricalContinuation(
  target: { workspaceId: string; sessionId: string },
  direction: "older" | "newer",
  cursor: ChatHistoryContinuationCursor,
) {
  const page = await fetchChatHistoryContinuation({ ...target, direction, cursor });
  if (page.cursorState === "stale") {
    throw new Error("Historical continuation is stale because its boundary message changed");
  }
  if (!isHistoricalContinuationValid(page, direction, cursor, target)) {
    throw new Error("Historical continuation identity did not match the requested cursor");
  }
  return page;
}

interface SidebarPageRequest {
  workspaceId?: string;
  view: ChatHistoryView;
  query: string;
  limit: number;
  mode?: ChatMode;
  signal: AbortSignal;
}

export function readSidebarPage(request: SidebarPageRequest, cursor: string | undefined) {
  const { workspaceId, view, query, limit, mode, signal } = request;
  return query
    ? fetchChatSessionSearch(
        {
          query,
          mode: "discovery",
          view,
          limit,
          workspaceId,
          cursor,
          surface: mode,
          includeActivity: true,
        },
        { signal },
      ).then(projectChatSessionSearch)
    : fetchChatSessions(
        {
          scope: "all",
          view,
          limit,
          workspaceId,
          cursor,
          mode,
          includeActivity: true,
        },
        { signal },
      );
}

export async function reconcileSidebarPages(
  request: SidebarPageRequest,
  cursors: Array<string | undefined>,
  readRetained: () => ChatSessionsResponse | null,
  isCurrent: () => boolean,
) {
  const pages = await Promise.all(cursors.map((cursor) => readSidebarPage(request, cursor)));
  if (!isCurrent()) return;
  // Cursor absence doesn't prove that the retained conversation left this workspace or view.
  const retainedIds = readRetained()?.items.map((item) => item.sessionId) ?? [];
  const members = new Map<string, ChatSessionsResponse["items"][number]>();
  for (let offset = 0; offset < retainedIds.length; offset += 100) {
    const sessionIds = retainedIds.slice(offset, offset + 100);
    const response = await fetchChatSessions(
      {
        sessionIds,
        workspaceId: request.workspaceId,
        scope: "all",
        view: request.view,
        mode: request.mode,
        q: request.query || undefined,
        includeActivity: true,
      },
      { signal: request.signal },
    );
    if (!isCurrent()) return;
    if (sidebarMembershipIncomplete(response, sessionIds)) {
      throw new Error("Conversation membership could not be verified. The previous list is retained.");
    }
    for (const record of response.items) members.set(record.sessionId, record);
  }
  const records = new Map(pages.flatMap((page) => page.items).map((record) => [record.sessionId, record]));
  return (current: ChatSessionsResponse) => reconcileSidebarSessions(current, members, records);
}
