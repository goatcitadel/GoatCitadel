import { Plus, RefreshCw } from "lucide-react";
import { HeaderAction } from "../../ui/HeaderAction";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchAgents } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { revealTarget } from "../../app/reveal-target";

import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Field } from "../../ui/Field";
import { LibraryAgentEditor } from "./LibraryAgentEditor";
import { LibraryImportedAgents } from "./LibraryImportedAgents";
import { LIBRARY_SECTION_LABELS } from "./library-sections";
import { AreaHeader } from "../../ui/AreaHeader";
import { RELATED_PAGES_LIST, RelatedPageRow } from "../../ui/RelatedPageRow";
import { Section } from "../../ui/Section";
import { CATALOG_PATH } from "./capability-catalog-route";
import { AREA_PAGE } from "../../ui/area-layout";

const AGENT_VIEWS = [
  { id: "profiles", label: "Profiles" },
  { id: "catalog", label: "Imported catalog" },
] as const;

export function LibraryAgentsWorkspace({ workspaceId }: { workspaceId: string }) {
  const access = useProjectAccess(workspaceId);
  return <AgentsWorkspace key={access.identity} workspaceId={workspaceId} identity={access.identity} />;
}
function AgentsWorkspace({ workspaceId, identity }: { workspaceId: string; identity: string }) {
  const route = useCockpitRoute();
  const params = new URLSearchParams(route.search),
    agentId = params.get("agentId"),
    catalog = params.get("view") === "catalog";
  const creating = !agentId && params.get("view") === "create";
  const [search, setSearch] = useState("");
  // Only an Open click moves focus to the editor; a deep link or a reload leaves it where it was.
  const revealRequested = useRef<string | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const holder = editorRef.current;
    if (!agentId || !holder || revealRequested.current !== agentId) return;
    const reveal = () => {
      // A request that was cleared (the profile failed to load) is over: stop waiting and take nothing.
      if (revealRequested.current !== agentId) return true;
      if (!revealTarget(holder.querySelector("h2"), "self")) return false;
      revealRequested.current = null;
      return true;
    };
    if (reveal()) return;
    // The profile loads after it opens, so its heading may not exist yet: wait for it.
    const watcher = new MutationObserver(() => {
      if (reveal()) watcher.disconnect();
    });
    watcher.observe(holder, { childList: true, subtree: true });
    return () => watcher.disconnect();
  }, [agentId]);
  const query = useQuery({
    queryKey: ["library", "agents", identity],
    queryFn: () => fetchAgents("all", 160),
    staleTime: 0,
  });
  function select(id?: string) {
    const next = new URLSearchParams(route.search);
    if (id) next.set("agentId", id);
    else next.delete("agentId");
    next.delete("view");
    next.set("shell", "cockpit");
    route.requestTransition((review) => {
      if (review.isCurrent()) {
        // Asked for only once the move is going ahead: a click the leave review cancels takes nothing later.
        revealRequested.current = id ?? null;
        review.navigate(`/library/agents?${next}`);
      }
    });
  }
  return (
    <section className={AREA_PAGE} aria-label="Library Agents">
      <AreaHeader
        title={LIBRARY_SECTION_LABELS.agents}
        description="Installation profiles and workspace imported definitions. Tool access remains governed by GoatCitadel policy and grants."
        actions={
          <>
            <HeaderAction
              icon={Plus}
              label="New agent profile"
              size="sm"
              onClick={() =>
                route.requestTransition((review) => {
                  if (review.isCurrent()) {
                    const next = new URLSearchParams(route.search);
                    next.delete("agentId");
                    next.set("view", "create");
                    next.set("shell", "cockpit");
                    review.navigate(`/library/agents?${next}`);
                  }
                })
              }
            />
            <HeaderAction
              icon={RefreshCw}
              label="Refresh agent profiles"
              size="sm"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            />
          </>
        }
      />
      {/* One segmented control; the pressed button names the open view (LB-N03). */}
      <div role="group" aria-label="Agent views" className="flex flex-wrap gap-2">
        {AGENT_VIEWS.map((view) => (
          <Button
            key={view.id}
            aria-pressed={catalog === (view.id === "catalog")}
            variant={catalog === (view.id === "catalog") ? "primary" : "secondary"}
            onClick={() =>
              route.requestTransition((review) => {
                if (review.isCurrent()) review.navigate(`/library/agents?view=${view.id}`);
              })
            }
          >
            {view.label}
          </Button>
        ))}
      </div>
      {query.isPending ? <p role="status">Loading agent profiles…</p> : null}
      {query.error ? <Callout tone="error">{describeApiError(query.error).summary}</Callout> : null}
      {!catalog ? (
        <>
          <Field label="Search agents">
            {(props) => (
              <input
                {...props}
                className="rounded-md border border-line bg-raised p-2"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            )}
          </Field>
          <p className="text-sm text-fg-muted">Up to 160 installation profiles.</p>
          <ul className="divide-y divide-line-subtle">
            {query.data?.items
              .filter((item) =>
                `${item.name} ${item.title} ${item.roleId} ${item.summary}`
                  .toLowerCase()
                  .includes(search.toLowerCase()),
              )
              .map((item) => (
                <li key={item.agentId} className="space-y-1 py-3">
                  <h2 className="font-semibold">{item.name}</h2>
                  <p className="text-sm text-fg-secondary">
                    {item.title}
                    {" · "}
                    {item.lifecycleStatus}
                    {" · "}
                    {item.isBuiltin ? "Built-in role" : "Custom profile"}
                    {" · "}
                    {item.sessionCount}
                    {" conversations"}
                  </p>
                  <Button size="sm" onClick={() => select(item.agentId)}>
                    Open {item.name}
                  </Button>
                </li>
              ))}
          </ul>
          {creating ? (
            <LibraryAgentEditor key="new" workspaceId={workspaceId} onClose={() => select()} />
          ) : agentId ? (
            <div ref={editorRef}>
              <LibraryAgentEditor
                key={`${workspaceId}:${agentId}`}
                workspaceId={workspaceId}
                agentId={agentId}
                onLoadFailed={() => {
                  revealRequested.current = null;
                }}
              />
            </div>
          ) : null}
        </>
      ) : (
        <LibraryImportedAgents workspaceId={workspaceId} />
      )}
      <Section title="Related pages">
        <ul className={RELATED_PAGES_LIST}>
          <RelatedPageRow
            href={CATALOG_PATH}
            scope={["library-agents-related", workspaceId]}
            name={LIBRARY_SECTION_LABELS.capabilities}
            about="Proposed by GoatCitadel or offered by your other devices"
          />
          <RelatedPageRow
            href="/library/prompt-packs?shell=cockpit"
            scope={["library-agents-related", workspaceId]}
            name={LIBRARY_SECTION_LABELS["prompt-packs"]}
            about="See how well a model answers a set of prompts you choose"
          />
        </ul>
      </Section>
    </section>
  );
}
