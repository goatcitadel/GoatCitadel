import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Folder, MessageSquare, Plus } from "lucide-react";
import { fetchChatProjects, fetchChatSessions } from "@goatcitadel/mission-control-shared/api/chat";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useCockpitNavigation } from "../../app/cockpit-navigation-context";
import type { ChatProjectFilterOption } from "./ChatConversationFilters";

interface NavigationProps {
  rail: MissionThreadedSessionRailData;
  projectOptions?: readonly ChatProjectFilterOption[];
  onOpenProjects: () => void;
  onDone?: () => void;
  inSheet?: boolean;
}

const PROJECT_LIMIT = 20;

// Follow the same keys as Recent, including entries inside the open project.
function moveProjectFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLButtonElement))
    return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const index = buttons.indexOf(event.target);
  if (index === -1) return;
  const destinations: Record<string, HTMLButtonElement | undefined> = {
    ArrowDown: buttons[index + 1],
    ArrowUp: buttons[index - 1],
    Home: buttons[0],
    End: buttons.at(-1),
  };
  const target = destinations[event.key];
  if (target) {
    event.preventDefault();
    target.focus();
  }
}

/** Reuse the Chat controller's choices on first entry. The Projects page refreshes its own catalog
 * after edits, even while Chat is retained. Prefer that scoped result once available. */
export function ProjectNavigation({ rail, projectOptions, onOpenProjects, onDone, inSheet }: NavigationProps) {
  const { activeWorkspaceId, activeCitadelId: citadelId } = useUiPreferences();
  const workspaceId = activeWorkspaceId ?? "default";
  const access = useProjectAccess(JSON.stringify([citadelId, workspaceId]));
  const { navigate } = useCockpitNavigation();
  const catalog = useQuery({
    queryKey: ["chat-projects", access.identity],
    queryFn: ({ signal }) => fetchChatProjects("all", 300, workspaceId, citadelId, { signal }),
    enabled: (query) => !rail.loading && (!projectOptions || Boolean(query.state.data)),
    staleTime: 30_000,
  });
  const projects = catalog.data
    ? catalog.data.items
        .filter((project) => project.workspaceId === workspaceId && project.lifecycleStatus === "active")
        .map((project) => ({ value: project.projectId, label: project.name }))
    : (projectOptions ?? []).filter(({ value }) => value && value !== "none" && value !== "all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const projectsLink = useRef<HTMLButtonElement>(null);
  const loading = !projectOptions && !catalog.data && (rail.loading || catalog.isPending);
  const choose = (action: () => void) => {
    if (!access.current()) return;
    action();
    onDone?.();
  };
  const row = `flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-raised ${inSheet ? "min-h-11" : "min-h-8"}`;
  const openAll = () => choose(onOpenProjects);
  return (
    <section
      aria-label="Project navigation"
      aria-busy={loading || catalog.isFetching}
      className="min-w-0 shrink-0 pb-1"
    >
      <div className="flex items-center justify-between">
        <h2 className="flex-1">
          <button
            ref={projectsLink}
            type="button"
            className={`${row} text-base font-semibold text-fg`}
            onClick={openAll}
          >
            Projects
          </button>
        </h2>
        <button
          type="button"
          aria-label="New project"
          title="New project"
          className={`inline-flex shrink-0 items-center justify-center rounded-md text-fg-secondary hover:bg-raised hover:text-fg ${inSheet ? "size-11" : "size-8"}`}
          onClick={() => choose(() => navigate("/chat/projects?create=1"))}
        >
          <Plus aria-hidden="true" className="size-4" />
        </button>
      </div>
      {loading ? (
        <p className="px-2 py-1 text-xs text-fg-muted">Loading projects…</p>
      ) : catalog.isError ? (
        <button
          type="button"
          className={`${row} text-xs text-accent`}
          onClick={() => {
            projectsLink.current?.focus();
            void catalog.refetch();
          }}
        >
          {catalog.data ? "Couldn’t refresh projects. Try again" : "Couldn’t load projects. Try again"}
        </button>
      ) : !projects.length ? (
        <p className="px-2 py-1 text-xs text-fg-muted">No active projects.</p>
      ) : null}
      <div
        onKeyDown={moveProjectFocus}
        className={`overflow-y-auto text-sm text-fg-secondary [scrollbar-width:thin] ${inSheet ? "max-h-64" : "max-h-44"}`}
      >
        {projects.slice(0, PROJECT_LIMIT).map(({ value: projectId, label }) => {
          const identity = JSON.stringify([access.identity, projectId]);
          const open = expanded === identity;
          const Icon = open ? ChevronDown : ChevronRight;
          return (
            <div key={projectId}>
              <button
                type="button"
                className={`${row} aria-expanded:text-fg`}
                aria-expanded={open}
                title={label}
                onClick={() => setExpanded(open ? null : identity)}
              >
                <Folder aria-hidden="true" className="size-4 shrink-0" />
                <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">{label}</span>
                <Icon aria-hidden="true" className="size-4 shrink-0" />
              </button>
              {open ? (
                <div className="pl-4">
                  <button
                    type="button"
                    className={`${row} text-xs font-medium text-accent`}
                    onClick={() => choose(() => navigate(`/chat/projects/${encodeURIComponent(projectId)}`))}
                  >
                    Open project
                  </button>
                  <ProjectConversations
                    key={identity}
                    identity={identity}
                    workspaceId={workspaceId}
                    citadelId={citadelId}
                    projectId={projectId}
                    selected={rail.selectedSessionId}
                    onSelect={(id) => choose(() => rail.onSelectSession(id))}
                    row={row}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
        {projects.length > PROJECT_LIMIT ? (
          <button type="button" className={`${row} text-accent`} onClick={openAll}>
            View all projects
          </button>
        ) : null}
      </div>
    </section>
  );
}

/** Only the expanded project reads a page. Search, folders and history filters belong to Recent. */
function ProjectConversations({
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
