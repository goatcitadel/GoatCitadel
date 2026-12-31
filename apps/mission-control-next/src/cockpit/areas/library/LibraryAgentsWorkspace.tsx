import { Plus, RefreshCw } from "lucide-react";
import { HeaderAction } from "../../ui/HeaderAction";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchAgents } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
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
  const client = useQueryClient();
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
  const term = search.trim().toLowerCase();
  const visible = query.data?.items.filter((item) =>
    [
      item.name,
      item.title,
      item.roleId,
      item.summary,
      item.specialist?.whenToUse,
      ...(item.specialties ?? []),
      ...(item.aliases ?? []),
    ].some((value) => value?.toLowerCase().includes(term)),
  );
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
        description="Choose a specialist, edit how it works or create a role. Profiles apply across workspaces. Imported definitions stay in this workspace."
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
              onClick={() => {
                void query.refetch();
                if (agentId) void client.invalidateQueries({ queryKey: ["library", "agent", agentId] });
              }}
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
      {query.error ? <Callout tone="error">{describeApiError(query.error).summary}</Callout> : null}
      {!catalog ? (
        <>
          {creating ? (
            <LibraryAgentEditor key="new" workspaceId={workspaceId} onClose={() => select()} />
          ) : agentId ? (
            <div ref={editorRef} className="min-w-0">
              <LibraryAgentEditor
                key={`${workspaceId}:${agentId}`}
                workspaceId={workspaceId}
                agentId={agentId}
                onClose={() => select()}
                onLoadFailed={() => {
                  revealRequested.current = null;
                }}
              />
            </div>
          ) : null}
          <Field label="Search agents">
            {(props) => (
              <input
                {...props}
                className="w-full rounded-md border border-line bg-raised p-2"
                placeholder="Search by name, task or specialty"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            )}
          </Field>
          <p className="text-sm text-fg-muted" role="status">
            {query.isPending ? "Loading agent profiles…" : null}
            {visible && query.data ? (
              <>
                {visible.length === 0 && term
                  ? "No profiles match your search."
                  : `${plural(visible.length, "profile")}${term ? " found" : ""}`}
                {query.data.items.length === 160 ? " · Showing the first 160 profiles" : ""}
              </>
            ) : null}
          </p>
          <ul className="divide-y divide-line-subtle">
            {visible?.map((item) => (
              <li key={item.agentId} className="flex flex-wrap items-center justify-between gap-2 py-3 sm:flex-nowrap">
                <div className="min-w-0 space-y-1 wrap-anywhere">
                  <h2 className="font-semibold">{item.name}</h2>
                  <p className="text-sm text-fg-secondary">{item.specialist?.whenToUse ?? item.summary}</p>
                  <p className="text-sm text-fg-secondary">
                    {item.title}
                    {" · "}
                    {item.lifecycleStatus === "archived" ? "Archived" : "Active"}
                    {" · "}
                    {item.isBuiltin
                      ? item.specialistSource === "custom"
                        ? "Customized role"
                        : "Built-in role"
                      : "Custom profile"}
                    {" · "}
                    {plural(item.sessionCount, "conversation")}
                  </p>
                </div>
                <Button
                  className="max-w-full shrink-0 sm:max-w-2/5 wrap-anywhere whitespace-normal"
                  size="sm"
                  onClick={() => select(item.agentId)}
                >
                  Open {item.name}
                </Button>
              </li>
            ))}
          </ul>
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
