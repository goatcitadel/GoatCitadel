import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaHeader, AreaTabsProvider } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { ActivityPage } from "./activity/ActivityPage";
import { AgentEditor } from "./AgentEditor";
import { AgentHistory } from "./AgentHistory";
import { AGENTS_TABS, IMPORT_AGENT_HREF } from "./agents-links";
import { agentQuery } from "./agents-queries";
import { DEFAULT_LIST_VIEW } from "./agent-view";
import { ImportedAgents } from "./ImportedAgents";
import { MyAgents } from "./MyAgents";
import { NewAgent } from "./NewAgent";
import { TemplatesPage } from "./templates/TemplatesPage";
import { TestingPage } from "./testing/TestingPage";

/**
 * The Agents area. One address, `/agents`, with the query its old Library page used: `agentId` opens an agent (and
 * `view=history` its versions), `view=create` starts a new one (`start` names the starting point), `view=templates` is
 * the Templates tab, `view=testing` is the Testing tab (`testId` opens one test), `view=activity` is the Activity tab
 * (`run` opens one run) and `view=catalog` is the Imported tab.
 */
export function AgentsArea() {
  const { search, navigate } = useCockpitRoute();
  const workspaceId = useUiPreferences().activeWorkspaceId ?? "default";
  const access = useProjectAccess("agents");
  const params = new URLSearchParams(search);
  const agentId = params.get("agentId");
  const view = params.get("view");
  const imported = !agentId && view === "catalog";
  const testing = !agentId && view === "testing";
  const templates = !agentId && view === "templates";
  const activity = !agentId && view === "activity";
  // Kept here, so coming back from an agent finds the list as it was left.
  const [list, setList] = useState(DEFAULT_LIST_VIEW);
  const inside = Boolean(agentId) || view === "create";
  return (
    <AreaTabsProvider
      label="Agents sections"
      tabs={AGENTS_TABS}
      current={
        inside
          ? ""
          : imported
            ? "imported"
            : testing
              ? "testing"
              : templates
                ? "templates"
                : activity
                  ? "activity"
                  : "mine"
      }
      parent={inside ? AGENTS_TABS[0] : undefined}
      navigate={(href) => navigate(href)}
    >
      <section key={access.identity} className={`${AREA_PAGE} min-h-full`}>
        {agentId ? (
          <OneAgent key={agentId} agentId={agentId} history={view === "history"} workspaceId={workspaceId} />
        ) : view === "create" ? (
          <NewAgent workspaceId={workspaceId} start={params.get("start") ?? undefined} />
        ) : templates ? (
          <TemplatesPage />
        ) : testing ? (
          <TestingPage runId={params.get("testId") ?? undefined} workspaceId={workspaceId} />
        ) : activity ? (
          <ActivityPage workspaceId={workspaceId} />
        ) : imported ? (
          <>
            <AreaHeader
              title="Imported"
              description={
                <>
                  A catalog of agent definitions from a Git repository. They do nothing until you approve them. To bring
                  in one agent from a file, use{" "}
                  <NativeOwnerLink scope="agent-import" href={IMPORT_AGENT_HREF} className="underline">
                    Import on My Agents
                  </NativeOwnerLink>
                  .
                </>
              }
            />
            <ImportedAgents key={workspaceId} workspaceId={workspaceId} />
          </>
        ) : (
          <MyAgents
            workspaceId={workspaceId}
            view={list}
            onView={(change) => setList((current) => ({ ...current, ...change }))}
          />
        )}
      </section>
    </AreaTabsProvider>
  );
}

function OneAgent({ agentId, history, workspaceId }: { agentId: string; history: boolean; workspaceId: string }) {
  const query = useQuery(agentQuery(agentId));
  if (!query.data)
    return (
      <>
        <AreaHeader title="Agent" />
        {query.isError ? (
          <EmptyState
            tone="error"
            title="This agent couldn't be opened"
            description={describeApiError(query.error).summary}
            action={<Button onClick={() => void query.refetch()}>Try again</Button>}
          />
        ) : (
          <p className="text-sm text-fg-muted">Opening the agent…</p>
        )}
      </>
    );
  return history ? (
    <AgentHistory agent={query.data} workspaceId={workspaceId} />
  ) : (
    <AgentEditor agent={query.data} available={!query.isFetching && !query.isError} workspaceId={workspaceId} />
  );
}
