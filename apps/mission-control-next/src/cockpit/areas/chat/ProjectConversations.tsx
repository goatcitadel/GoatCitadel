import { useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MessageSquare } from "lucide-react";
import { fetchChatSessions } from "@goatcitadel/mission-control-shared/api/chat";

/** Only the expanded project reads a page. Search, folders and history filters belong to Recent. */
export function ProjectConversations({
  identity,
  workspaceId,
  citadelId,
  projectId,
  selected,
  onSelect,
  row,
}: {
  identity: string;
  workspaceId: string;
  citadelId?: string;
  projectId: string;
  selected: string | null;
  onSelect: (sessionId: string) => void;
  row: string;
}) {
  const [pages, setPages] = useState<string[]>([]);
  const page = useRef<HTMLDivElement>(null);
  const cursor = pages.at(-1);
  const query = useQuery({
    queryKey: ["chat-project-navigation", identity, cursor],
    queryFn: ({ signal }) =>
      fetchChatSessions(
        {
          workspaceId,
          citadelId,
          projectId,
          cursor,
          scope: "mission",
          view: "active",
          limit: 12,
        },
        { signal },
      ),
    retry: false,
  });
  const sessions = query.data?.items.filter(
    (item) =>
      item.workspaceId === workspaceId &&
      item.projectId === projectId &&
      item.scope === "mission" &&
      item.lifecycleStatus === "active" &&
      item.includeInHistory,
  );
  const next = query.data?.nextCursor;
  // Keep focus inside the list while the pager is replaced. A user who moved elsewhere
  // during the request must never be pulled back when the response arrives.
  function changePage(nextPages: string[]) {
    page.current?.focus({ preventScroll: true });
    setPages(nextPages);
  }
  useLayoutEffect(() => {
    const element = page.current;
    if (element && element === document.activeElement && !query.isFetching) {
      element.querySelector<HTMLButtonElement>("button")?.focus();
    }
  }, [cursor, query.isFetching, query.dataUpdatedAt, query.errorUpdatedAt]);
  return (
    <div ref={page} role="group" aria-label="Project conversations" tabIndex={-1} aria-busy={query.isFetching}>
      {query.isPending ? <p className="p-2 text-xs text-fg-muted">Loading conversations…</p> : null}
      {query.isError ? (
        <button
          type="button"
          className={`${row} text-xs text-accent`}
          onClick={() => {
            page.current?.focus({ preventScroll: true });
            void query.refetch();
          }}
        >
          {query.data ? "Couldn’t refresh conversations. Try again" : "Couldn’t load conversations. Try again"}
        </button>
      ) : null}
      {!query.isError && !sessions?.length && query.data && !next ? (
        <p className="p-2 text-xs text-fg-muted">{cursor ? "No more conversations." : "No active conversations."}</p>
      ) : null}
      {sessions?.map((session) => (
        <button
          key={session.sessionId}
          type="button"
          title={session.title || "Untitled conversation"}
          data-current-row=""
          aria-current={selected === session.sessionId ? "page" : undefined}
          className={`${row} aria-[current=page]:bg-accent/15 aria-[current=page]:font-medium aria-[current=page]:text-fg`}
          onClick={() => onSelect(session.sessionId)}
        >
          <MessageSquare aria-hidden="true" className="size-4 shrink-0" />
          <span className="line-clamp-2 min-w-0 wrap-anywhere">{session.title || "Untitled conversation"}</span>
        </button>
      ))}
      {cursor ? (
        <button type="button" className={`${row} text-xs text-accent`} onClick={() => changePage(pages.slice(0, -1))}>
          Previous conversations
        </button>
      ) : null}
      {next && next !== cursor ? (
        <button type="button" className={`${row} text-xs text-accent`} onClick={() => changePage([...pages, next])}>
          More conversations
        </button>
      ) : null}
    </div>
  );
}
