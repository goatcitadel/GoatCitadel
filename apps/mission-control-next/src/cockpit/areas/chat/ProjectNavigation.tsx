import { DeferredControlStatus } from "../../ui/DeferredControlStatus";
import {
  createDeferredDialogRuntime,
  useDeferredDialogRuntime,
} from "@goatcitadel/mission-control-shared/components/ui/deferred-dialog";
import { useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Folder, Plus } from "lucide-react";
import { fetchChatProjects } from "@goatcitadel/mission-control-shared/api/chat";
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
const projectLoader = createDeferredDialogRuntime(() => import("./ProjectConversations"));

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
  const { runtime: conversations, failed } = useDeferredDialogRuntime(expanded !== null, projectLoader);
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
                  {conversations ? (
                    <conversations.ProjectConversations
                      key={identity}
                      identity={identity}
                      workspaceId={workspaceId}
                      citadelId={citadelId}
                      projectId={projectId}
                      selected={rail.selectedSessionId}
                      onSelect={(id) => choose(() => rail.onSelectSession(id))}
                      row={row}
                    />
                  ) : (
                    <DeferredControlStatus failed={failed} className="p-2 text-xs text-fg-muted">
                      {failed
                        ? "Couldn’t load conversations. Close and reopen this project to try again."
                        : "Loading conversations…"}
                    </DeferredControlStatus>
                  )}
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
