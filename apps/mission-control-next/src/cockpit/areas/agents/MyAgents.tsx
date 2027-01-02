import { useRef, useState } from "react";
import { Plus, Upload } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  archiveAgentProfile,
  restoreAgentProfile,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useConfiguredProviders } from "../../data/use-model-label";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaHeader } from "../../ui/AreaHeader";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { EmptyState } from "../../ui/EmptyState";
import { HeaderAction } from "../../ui/HeaderAction";
import { PageRefresh } from "../../ui/PageRefresh";
import { RELATED_PAGES_LIST, RelatedPageRow } from "../../ui/RelatedPageRow";
import { Section } from "../../ui/Section";
import { Skeleton } from "../../ui/Skeleton";
import { CATALOG_PATH } from "../library/capability-catalog-route";
import { LIBRARY_SECTION_LABELS } from "../library/library-sections";
import { activityHref } from "./activity/activity-filters";
import { AgentListItem } from "./AgentListItem";
import { AgentToolbar } from "./AgentToolbar";
import { DuplicateAgentForm } from "./DuplicateAgentForm";
import { agentKeys } from "./agent-keys";
import {
  agentHistoryHref,
  agentHref,
  IMPORT_AGENT_HREF,
  NEW_AGENT_HREF,
  TEMPLATES_HREF,
  TESTING_HREF,
} from "./agents-links";
import { AGENT_LIST_LIMIT, agentListQuery } from "./agents-queries";
import { ExportAgentDialog } from "./templates/ExportAgentDialog";
import { savedCandidate, useTestSetup, withCandidate } from "./testing/test-setup";
import { selectAgents, type AgentListView } from "./agent-view";

export function MyAgents({
  view,
  onView,
  workspaceId,
}: {
  view: AgentListView;
  onView: (change: Partial<AgentListView>) => void;
  workspaceId: string;
}) {
  const { navigate } = useCockpitRoute();
  const query = useQuery(agentListQuery());
  const providers = useConfiguredProviders();
  const [copying, setCopying] = useState<AgentProfileRecord>();
  const [exporting, setExporting] = useState<AgentProfileRecord>();
  const used = useRef<string>(undefined);
  // The menu item that opened a dialog is gone by now, so focus goes back to the menu's button.
  const menuButton = () => document.querySelector<HTMLElement>(`[data-agent-menu="${CSS.escape(used.current ?? "")}"]`);
  const lifecycle = useLifecycle();
  const test = useTestSetup(workspaceId);
  const agents = query.data?.items ?? [];
  const shown = selectAgents(agents, view);
  const archivedCount = agents.filter((agent) => agent.lifecycleStatus === "archived").length;
  const noCustom = !view.archived && !view.search.trim() && !agents.some((agent) => !agent.isBuiltin);
  return (
    <>
      <AreaHeader
        title={view.archived ? "Archived agents" : "My Agents"}
        description="Agents that work their own way, with their own model, skills and tools. They can never do more than you already allow."
        actions={
          <>
            <HeaderAction icon={Upload} label="Import" onClick={() => navigate(IMPORT_AGENT_HREF)} />
            <HeaderAction
              icon={Plus}
              label="New agent"
              variant="primary"
              phoneLabel="New"
              wideIcon
              onClick={() => navigate(NEW_AGENT_HREF)}
            />
            <PageRefresh live={!query.isError} busy={query.isFetching} onRefresh={() => void query.refetch()} />
          </>
        }
      />
      {query.data ? <AgentToolbar view={view} onChange={onView} /> : null}
      {lifecycle.notice}
      {query.isError ? (
        <LoadFailed error={query.error} hasList={Boolean(query.data)} onRetry={() => void query.refetch()} />
      ) : null}
      {query.isPending ? <Loading /> : null}
      {shown.length ? (
        <ul
          aria-label="Agents"
          className={view.layout === "list" ? "divide-y divide-line-subtle" : "grid grid-cols-1 gap-2 sm:grid-cols-2"}
        >
          {shown.map((agent) => (
            <AgentListItem
              key={agent.agentId}
              agent={agent}
              providers={providers}
              layout={view.layout}
              busy={lifecycle.busy}
              onOpen={({ agentId }) => navigate(agentHref(agentId))}
              onTest={(agent) => {
                test.setValue(withCandidate(savedCandidate(agent)));
                navigate(TESTING_HREF);
              }}
              onActivity={({ agentId }) => navigate(activityHref({ agent: agentId, period: "all" }))}
              onHistory={({ agentId }) => navigate(agentHistoryHref(agentId))}
              onDuplicate={(agent) => {
                used.current = agent.agentId;
                setCopying(agent);
              }}
              onExport={(agent) => {
                used.current = agent.agentId;
                setExporting(agent);
              }}
              onArchive={(target) => void lifecycle.change(target)}
            />
          ))}
        </ul>
      ) : null}
      {query.data && !shown.length ? <NothingShown view={view} noCustom={noCustom} onView={onView} /> : null}
      {query.data && noCustom && shown.length && view.filter === "all" ? (
        <p className="text-sm text-fg-secondary">
          Your built-in agents are ready to use. Make your own when you want a different way of working, model or set of
          tools.
        </p>
      ) : null}
      {query.data && (view.archived || archivedCount > 0) ? (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-fg-muted">
          {view.archived ? null : `${plural(archivedCount, "archived agent")}.`}
          <Button size="sm" variant="ghost" onClick={() => onView({ archived: !view.archived })}>
            {view.archived ? "Show active agents" : "Show archived"}
          </Button>
        </p>
      ) : null}
      {agents.length === AGENT_LIST_LIMIT ? (
        <p className="text-sm text-fg-muted">Showing the first {AGENT_LIST_LIMIT} agents.</p>
      ) : null}
      <Section title="Related pages">
        <ul className={RELATED_PAGES_LIST}>
          <RelatedPageRow
            href={CATALOG_PATH}
            scope="agents-related"
            name={LIBRARY_SECTION_LABELS.capabilities}
            about="Proposed by GoatCitadel or offered by your other devices"
          />
          <RelatedPageRow
            href="/library/prompt-packs?shell=cockpit"
            scope="agents-related"
            name={LIBRARY_SECTION_LABELS["prompt-packs"]}
            about="See how well a model answers a set of prompts you choose"
          />
        </ul>
      </Section>
      <Dialog
        open={Boolean(copying)}
        onOpenChange={(open) => {
          if (!open) setCopying(undefined);
        }}
        getReturnFocus={menuButton}
        title={`Copy ${copying?.name ?? "agent"}`}
      >
        {copying ? (
          <DuplicateAgentForm
            key={copying.agentId}
            agent={copying}
            onCopied={(copy) => {
              setCopying(undefined);
              navigate(agentHref(copy.agentId));
            }}
          />
        ) : null}
      </Dialog>
      {exporting ? (
        <ExportAgentDialog agent={exporting} getReturnFocus={menuButton} onClose={() => setExporting(undefined)} />
      ) : null}
    </>
  );
}

/** Archive and restore undo each other, so neither asks first; the notice offers the way back. */
function useLifecycle() {
  const access = useProjectAccess("agent-lifecycle");
  const client = useQueryClient();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ agent: AgentProfileRecord } | { error: string }>();
  async function change(agent: AgentProfileRecord) {
    if (pending.current || !access.current()) return;
    pending.current = true;
    setBusy(true);
    try {
      const saved = await (agent.lifecycleStatus === "archived" ? restoreAgentProfile : archiveAgentProfile)(
        agent.agentId,
      );
      if (access.current()) setResult({ agent: saved });
    } catch (cause) {
      if (access.current()) setResult({ error: `${agent.name} wasn't changed. ${describeApiError(cause).summary}` });
    } finally {
      pending.current = false;
      if (access.current()) {
        setBusy(false);
        void client.invalidateQueries({ queryKey: agentKeys.list() });
        void client.invalidateQueries({ queryKey: agentKeys.one(agent.agentId) });
      }
    }
  }
  const notice = !result ? null : "error" in result ? (
    <Callout tone="error">{result.error}</Callout>
  ) : (
    <Callout>
      <span className="flex flex-wrap items-center gap-2">
        {result.agent.lifecycleStatus === "archived"
          ? `${result.agent.name} is archived. It gets no new work, and nothing was deleted.`
          : `${result.agent.name} is active again.`}
        <Button size="sm" loading={busy} onClick={() => void change(result.agent)}>
          Undo
        </Button>
      </span>
    </Callout>
  );
  return { busy, change, notice };
}

function NothingShown({
  view,
  noCustom,
  onView,
}: {
  view: AgentListView;
  noCustom: boolean;
  onView: (change: Partial<AgentListView>) => void;
}) {
  const { navigate } = useCockpitRoute();
  if (view.search.trim())
    return (
      <EmptyState
        title="No agents match."
        action={<Button onClick={() => onView({ search: "" })}>Clear search</Button>}
      />
    );
  if (view.archived) return <EmptyState title="No archived agents" />;
  return noCustom && view.filter !== "builtin" ? (
    <EmptyState
      title="No custom agents yet"
      description="Your built-in agents are ready to use. Make your own when you want a different way of working, model or set of tools."
      action={
        <span className="flex flex-wrap justify-center gap-2">
          <Button variant="primary" onClick={() => navigate(NEW_AGENT_HREF)}>
            New agent
          </Button>
          <Button onClick={() => navigate(TEMPLATES_HREF)}>Browse templates</Button>
        </span>
      }
    />
  ) : (
    <EmptyState
      title="No agents here"
      action={<Button onClick={() => onView({ filter: "all" })}>Show all agents</Button>}
    />
  );
}

function LoadFailed({ error, hasList, onRetry }: { error: unknown; hasList: boolean; onRetry: () => void }) {
  const { summary } = describeApiError(error);
  return (
    <Callout tone="error">
      <span className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 basis-64">
          {hasList ? (
            <>This list may be out of date. {summary}</>
          ) : (
            <>
              <strong>Your agents couldn&apos;t be loaded.</strong> {summary} Nothing has been lost, and agents already
              working keep going.
            </>
          )}
        </span>
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      </span>
    </Callout>
  );
}

function Loading() {
  return (
    <>
      <p className="text-sm text-fg-muted">Loading your agents…</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {[0, 1, 2, 3].map((item) => (
          <Skeleton key={item} className="h-36" />
        ))}
      </div>
    </>
  );
}
