import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { buildAppHref, getRouteReleaseScope, parseAppRoute } from "../../../app/route-model";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { RunDetailRoutePage } from "../../../features/native-routes/ops/RunDetailRoutePage";
import { ReleaseScopeBadge } from "../../../features/native-routes/NativeRoutePageLayout";
import type { NativeRoutePagesProps } from "../../../features/native-routes/types";
import { KanbanRoutePage } from "../../../features/native-routes/ops/KanbanRoutePage";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_COLUMN } from "../../ui/area-layout";
import { EmbeddedClassicPage } from "../../ui/EmbeddedClassicPage";
import { useActiveWorkspaceLabel } from "../../data/use-workspace-name";
import { WorkArchive } from "./WorkArchive";
import { useOperatorInbox } from "../../data/use-operator-inbox";
import { inboxMatchesWorkspace } from "../inbox/inbox-presentation";
import { OLDER_KANBAN_VIEW } from "./WorkMoreViews";

/** Reuse the revision-aware action owner and its self-contained native styles. */
export function WorkKanban() {
  const { activeWorkspaceId, activeCitadelId, setActiveWorkspaceId } = useUiPreferences();
  const workspaceId = activeWorkspaceId ?? "default";
  const workspaceLabel = useActiveWorkspaceLabel();
  const location = useCockpitRoute();
  const route = parseAppRoute(new URL("/ops/kanban" + location.search + location.hash, "http://cockpit.invalid"));
  const taskId = new URLSearchParams(location.search).get("taskId");
  // WK-01: the embedded page gets the shell's own decision count for this workspace, not a hard-coded zero.
  const inbox = useOperatorInbox(workspaceId);
  const pendingApprovals =
    !inbox.isError && inboxMatchesWorkspace(inbox.data, workspaceId)
      ? inbox.data.counts.needs_decision.known
      : undefined;
  const access = useProjectAccess(JSON.stringify(["work-kanban", activeCitadelId, workspaceId, taskId]));
  const props: NativeRoutePagesProps = {
    activeWorkspaceId: workspaceId,
    activeWorkspaceName: workspaceLabel,
    activeCitadelId: activeCitadelId ?? undefined,
    pendingApprovals,
    setActiveWorkspaceId,
    route,
    navigate: (next, options) => location.navigate(buildAppHref(next), options),
  };
  return (
    <section className="min-w-0">
      {/* The classic owner below keeps its own page header; this one carries the Work tabs. */}
      {/* On a phone the wrapper has no box, so the header stays at the top of the whole page. */}
      <div
        className={`${AREA_COLUMN} flex flex-col gap-3 px-4 pt-4 max-sm:contents max-sm:[&>header]:m-0 max-sm:[&>p]:mx-4 max-sm:[&>p]:mt-3 sm:px-6 sm:pt-6`}
      >
        {/* On a run, the embedded run page drops its own h1; its id stays in the run page technical details (WK-R03). */}
        <AreaHeader
          title={
            route.runId || route.view === "run-detail" ? (route.runId ? "Run" : "Run detail") : OLDER_KANBAN_VIEW.label
          }
          description={
            route.runId || route.view === "run-detail"
              ? "A run opened from the classic view's Kanban, with its saved steps and outcome."
              : "The older task Kanban, kept for its advanced task actions. Board is the main Work view."
          }
        />
        <p className="text-sm text-fg-secondary">
          {"Editing a task here does not start a run. Archived tasks are in "}
          <NativeOwnerLink href="/work/archive" scope={workspaceId} className="font-medium text-accent hover:underline">
            Work › Archived tasks
          </NativeOwnerLink>
          .
        </p>
      </div>
      <EmbeddedClassicPage>
        {route.runId || route.view === "run-detail" ? (
          <>
            <ReleaseScopeBadge status={getRouteReleaseScope(route).status} />
            <RunDetailRoutePage key={access.identity} {...props} />
          </>
        ) : (
          <KanbanRoutePage key={access.identity} {...props} />
        )}
      </EmbeddedClassicPage>
    </section>
  );
}

export { WorkArchive };
