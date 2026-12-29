import { MessagesSquare, Plus, RefreshCw } from "lucide-react";
import { useRef } from "react";
import { HeaderAction } from "../../ui/HeaderAction";
import { ProjectRecents } from "./ProjectRecents";
import { ProjectImport } from "./ProjectImport";
import { useQuery } from "@tanstack/react-query";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { fetchChatProjects } from "@goatcitadel/mission-control-shared/api/client";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  useProjectPinController,
  PROJECT_FILTER_VIEWS,
  type ProjectFilterView,
} from "../../../features/native-routes/projects/use-project-pin-archive";
import { useSessionViewState } from "../../../hooks/use-session-view-state";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { useWorkspaceName } from "../../data/use-workspace-name";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_COLUMN } from "../../ui/area-layout";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { EmptyState } from "../../ui/EmptyState";
import { WindowedRecordList } from "../../ui/WindowedRecordList";
import { ProjectEditor } from "./ProjectEditor";
import { ProjectDetail } from "./ProjectDetail";
import { ProjectReviewPage } from "./project-review/ProjectReviewPage";

export function ChatProjects() {
  const { activeCitadelId, activeWorkspaceId } = useUiPreferences();
  const access = useProjectAccess(JSON.stringify([activeCitadelId, activeWorkspaceId]));
  const [, projectId, page, reviewRunId] = useCockpitRoute().rest.map(decodeSegment);
  const workspaceId = activeWorkspaceId ?? "default";
  if (projectId && page === "reviews" && reviewRunId)
    return (
      <ProjectReviewPage
        key={JSON.stringify([access.identity, projectId, reviewRunId])}
        project={{ projectId, workspaceId, citadelId: activeCitadelId }}
        reviewRunId={reviewRunId}
      />
    );
  return <ProjectsWorkspace key={access.identity} workspaceId={workspaceId} citadelId={activeCitadelId} />;
}
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
function ProjectsWorkspace({ workspaceId, citadelId }: { workspaceId: string; citadelId?: string }) {
  const route = useCockpitRoute();
  const access = useProjectAccess(JSON.stringify([citadelId, workspaceId]));
  const workspaceName = useWorkspaceName(citadelId, workspaceId);
  const pins = useProjectPinController(workspaceId, access.presentationScope);
  const [query, setQuery] = useSessionViewState(`projects:${access.presentationScope}:query`, "");
  const searchField = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useSessionViewState<ProjectFilterView>(
    `projects:${access.presentationScope}:filter`,
    "active",
  );
  const projects = useQuery({
    queryKey: ["chat-projects", access.identity],
    queryFn: ({ signal }) => fetchChatProjects("all", 300, workspaceId, citadelId, { signal }),
    staleTime: 30_000,
  });
  const projectId = route.rest[1] ? decodeSegment(route.rest[1]) : undefined;
  // Sidebar and drawer use the same guarded URL. A detail link never opens a create form.
  const creating = !projectId && new URLSearchParams(route.search).get("create") === "1";
  const scoped = projects.data?.items.filter((project) => project.workspaceId === workspaceId) ?? [];
  const selected = scoped.find((project) => project.projectId === projectId);
  const visible = scoped.filter(
    (project) =>
      (filter === "all" ||
        (filter === "pinned" ? pins.isPinned(project.projectId) : project.lifecycleStatus === filter)) &&
      `${project.name} ${project.description ?? ""} ${project.workspacePath}`
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
  );
  const noProjects = !projects.isPending && !projects.error && !scoped.length;
  const startCreate = () => route.navigate("/chat/projects?create=1");
  const refresh = () => projects.refetch();
  const href = (id?: string) => `/chat/projects${id ? `/${encodeURIComponent(id)}` : ""}`;
  return (
    <section aria-label="Projects in Chat" className={`${AREA_COLUMN} grid min-w-0 gap-4 p-4 md:p-6`}>
      <AreaHeader
        title="Projects"
        description={
          <span className="wrap-anywhere" title={workspaceId}>
            Organize Chat context for {workspaceName ?? "this workspace"}.
          </span>
        }
        actions={
          <>
            {!creating ? (
              <HeaderAction icon={Plus} label="New project" variant="primary" onClick={startCreate} />
            ) : null}
            <HeaderAction
              icon={RefreshCw}
              label="Refresh projects"
              disabled={projects.isFetching}
              onClick={() => void refresh()}
            />
            <HeaderAction icon={MessagesSquare} label="Conversations" onClick={() => route.navigate("/chat")} />
          </>
        }
      />
      {!creating ? (
        <>
          <ProjectRecents key={`recents:${access.identity}`} workspaceId={workspaceId} />
          <ProjectImport
            key={`import:${access.identity}`}
            workspaceId={workspaceId}
            citadelId={citadelId}
            refresh={refresh}
          />
        </>
      ) : null}
      {projects.isPending ? <p role="status">Reading projects…</p> : null}
      {projects.error ? (
        <Callout tone="error">
          {describeApiError(projects.error).summary}{" "}
          {projects.data
            ? "Projects could not be refreshed. Saved details may be out of date. Refresh projects before making changes."
            : "Projects could not be loaded. Select Refresh projects to try again."}
        </Callout>
      ) : null}
      {creating ? (
        <ProjectEditor
          workspaceId={workspaceId}
          citadelId={citadelId}
          available={!projects.isPending && !projects.error}
          refresh={refresh}
          onClose={() => route.navigate(href(), { replace: true })}
          onSaved={(project) => {
            route.navigate(href(project.projectId), { replace: true });
          }}
        />
      ) : projectId ? (
        <>
          <Button className="justify-self-start" onClick={() => route.navigate(href())}>
            All projects
          </Button>
          {selected ? (
            <ProjectDetail
              key={selected.projectId}
              project={selected}
              workspaceId={workspaceId}
              citadelId={citadelId}
              available={!projects.error && !projects.isFetching}
              refresh={refresh}
              pinned={pins.isPinned(selected.projectId)}
              togglePin={() => pins.togglePinned(selected.projectId)}
            />
          ) : !projects.isPending && !projects.error ? (
            <Callout tone="warning" announce={false}>
              Project unavailable in this scope. It may be missing, unauthorized, or outside the loaded list. Refresh or
              return to all projects; the requested URL is preserved.
            </Callout>
          ) : null}
        </>
      ) : !projects.data ? null : noProjects ? (
        <EmptyState
          title="No projects yet"
          description="Projects you create with New project or import above appear here with their conversations and context."
        />
      ) : (
        <>
          <label className="grid min-w-0 gap-1 text-sm">
            Search projects
            <input
              ref={searchField}
              aria-label="Search projects"
              className="min-w-0 rounded-md border border-line-control bg-raised p-2 max-sm:min-h-11 max-sm:text-md"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div role="group" aria-label="Project views" className="flex flex-wrap gap-2">
            {PROJECT_FILTER_VIEWS.map((view) => (
              <Button
                key={view.id}
                aria-pressed={filter === view.id}
                variant={filter === view.id ? "primary" : "secondary"}
                onClick={() => setFilter(view.id)}
              >
                {view.label}
              </Button>
            ))}
          </div>
          {!projects.error && !visible.length ? (
            <div className="flex flex-wrap items-center gap-2">
              <p>No projects match this view.</p>
              <Button
                size="sm"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                  searchField.current?.focus();
                }}
              >
                Show all projects
              </Button>
            </div>
          ) : null}
          <WindowedRecordList items={visible} itemKey={(project) => project.projectId} label="Projects" threshold={50}>
            {(project) => (
              <article className="grid min-w-0 gap-2 border-b border-line-subtle py-3 [li:last-child_&]:border-b-0">
                <button
                  type="button"
                  className="w-full min-w-0 rounded-md p-2 text-left hover:bg-sunken"
                  onClick={() => route.navigate(href(project.projectId))}
                >
                  <span className="block wrap-anywhere font-medium text-fg">{project.name}</span>
                  <span className="block wrap-anywhere text-sm text-fg-secondary">
                    {project.description || project.workspacePath}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {project.lifecycleStatus === "archived" ? "Archived" : "Active"}
                    {pins.isPinned(project.projectId) ? " · Pinned" : ""}
                  </span>
                </button>
                <TechnicalDetails>
                  <p>Revision {project.revision}</p>
                </TechnicalDetails>
                <Button className="justify-self-start" onClick={() => pins.togglePinned(project.projectId)}>
                  {pins.isPinned(project.projectId) ? "Unpin" : "Pin"}
                  <span className="sr-only"> {project.name}</span>
                </Button>
              </article>
            )}
          </WindowedRecordList>
          <p className="text-xs text-fg-muted">
            Showing up to 300 projects in this scope. Pins are stored as local presentation preferences.
          </p>
        </>
      )}
    </section>
  );
}
