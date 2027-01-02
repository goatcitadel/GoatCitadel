import { useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  canonicalJsonString,
  type AgentConfigField,
  type AgentProfileRecord,
  type AgentRevisionSource,
  type AgentRevisionSummary,
} from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  fetchAgentRevisions,
  restoreAgentRevision,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { useProjectAccess } from "../../../features/native-routes/projects/use-project-access";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { useCockpitTitleDetail } from "../../app/cockpit-title-detail";
import { AreaHeader } from "../../ui/AreaHeader";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Dialog } from "../../ui/Dialog";
import { HeaderAction } from "../../ui/HeaderAction";
import { StatusBadge } from "../../ui/StatusBadge";
import { TimeText } from "../../ui/TimeText";
import { agentKeys } from "./agent-keys";
import { agentHref, TESTING_HREF } from "./agents-links";
import { agentRevisionQuery } from "./agents-queries";
import { builtinInstructions, settingsFromAgent } from "./agent-draft";
import { compareSettings, describeSettings } from "./agent-settings-diff";
import { SettingsChanges, SettingsFacts } from "./SettingsChanges";
import { savedCandidate, useTestSetup, versionCandidate, withCandidate } from "./testing/test-setup";
import { useFactNames } from "./use-fact-names";

const PAGE_SIZE = 50;
const SOURCES: Readonly<Record<AgentRevisionSource, string>> = {
  recorded: "As it was when its history began",
  created: "Created",
  edited: "Edited",
  restored: "Restored",
  duplicated: "Copied from another agent",
  imported: "Imported from a file",
};
const FIELDS: Readonly<Record<AgentConfigField, string>> = {
  name: "name",
  title: "title",
  summary: "description",
  specialties: "specialties",
  defaultTools: "suggested tools",
  aliases: "other names",
  presetDefaults: "composer preset",
  specialist: "instructions",
  access: "skills, tools or memory",
  model: "model",
  limits: "limits",
  appearance: "icon",
};

export function describeRevision({ source, origin, changedFields, unreadable }: AgentRevisionSummary): string {
  if (unreadable) return "Can't be read by this release";
  if (source === "restored" && origin) return `Restored from version ${origin.revision}`;
  if (source === "edited" && changedFields.length)
    return `Changed ${changedFields.map((field) => FIELDS[field] ?? "another setting").join(", ")}`;
  return SOURCES[source];
}

export function AgentHistory({ agent, workspaceId }: { agent: AgentProfileRecord; workspaceId: string }) {
  const { navigate } = useCockpitRoute();
  const { agentId } = agent;
  const query = useInfiniteQuery({
    queryKey: agentKeys.revisions(agentId),
    queryFn: ({ pageParam, signal }) =>
      fetchAgentRevisions(agentId, { limit: PAGE_SIZE, signal, ...(pageParam ? { before: pageParam } : {}) }),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextBefore,
    staleTime: 0,
  });
  const revisions = query.data?.pages.flatMap((page) => page.items) ?? [];
  const [picked, setPicked] = useState<number>();
  const chosen = revisions.find((entry) => entry.revision === picked) ?? revisions[0];
  const previous = chosen && revisions[revisions.indexOf(chosen) + 1];
  const list = useRef<HTMLUListElement>(null);
  useCockpitTitleDetail(`${agent.name} history`);
  return (
    <>
      <AreaHeader
        title={`${agent.name} history`}
        description="Every saved version is kept. Restoring one saves it as a new version."
        actions={<HeaderAction icon={Pencil} label="Edit agent" onClick={() => navigate(agentHref(agentId))} />}
      />
      {query.isError ? (
        <Callout tone="error">
          <span className="flex flex-wrap items-center gap-2">
            {describeApiError(query.error).summary}
            <Button size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </span>
        </Callout>
      ) : null}
      {query.isPending ? <p className="text-sm text-fg-muted">Reading saved versions…</p> : null}
      {chosen ? (
        <div className="flex min-w-0 flex-col gap-6 md:flex-row md:items-start">
          <div className="shrink-0 md:w-72">
            <ul
              ref={list}
              aria-label="Saved versions"
              className="divide-y divide-line-subtle border-y border-line-subtle"
            >
              {revisions.map((entry) => (
                <li key={entry.revision}>
                  <button
                    type="button"
                    aria-current={entry === chosen ? "true" : undefined}
                    onClick={() => setPicked(entry.revision)}
                    className="flex w-full items-start justify-between gap-2 px-2 py-2.5 text-left text-sm transition-colors hover:bg-sunken aria-[current]:bg-sunken"
                  >
                    <span className="min-w-0">
                      <span className="font-semibold text-fg">Version {entry.revision}</span>{" "}
                      <TimeText value={entry.createdAt} className="text-xs text-fg-muted" />
                      <span className="block text-fg-secondary wrap-anywhere">{describeRevision(entry)}</span>
                    </span>
                    {entry.revision === agent.revision ? (
                      <StatusBadge status={{ label: "In use", tone: "done" }} className="shrink-0" />
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
            {query.hasNextPage ? (
              <Button
                size="sm"
                variant="ghost"
                className="mt-2"
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                Show older versions
              </Button>
            ) : null}
          </div>
          <VersionDetails
            key={chosen.revision}
            agent={agent}
            chosen={chosen}
            previous={previous}
            workspaceId={workspaceId}
            onRestored={() => setPicked(undefined)}
            // The Restore button is gone once its version is in use, so the keyboard goes to that version in the list.
            restoredFocus={() => list.current?.querySelector<HTMLElement>("[aria-current]") ?? null}
          />
        </div>
      ) : null}
    </>
  );
}

function VersionDetails({
  agent,
  chosen,
  previous,
  workspaceId,
  onRestored,
  restoredFocus,
}: {
  agent: AgentProfileRecord;
  chosen: AgentRevisionSummary;
  previous?: AgentRevisionSummary;
  workspaceId: string;
  onRestored: () => void;
  restoredFocus: () => HTMLElement | null;
}) {
  const restored = useRef(false);
  const { navigate } = useCockpitRoute();
  const test = useTestSetup(workspaceId);
  const names = useFactNames(workspaceId);
  const defaults = builtinInstructions(agent);
  const readable = !chosen.unreadable;
  const comparable = readable && previous && !previous.unreadable;
  const after = useQuery({ ...agentRevisionQuery(agent.agentId, chosen.revision), enabled: readable });
  const before = useQuery({
    ...agentRevisionQuery(agent.agentId, previous?.revision ?? 0),
    enabled: Boolean(comparable),
  });
  const [reviewing, setReviewing] = useState(false);
  const restore = useRestore(agent, () => {
    restored.current = true;
    setReviewing(false);
    onRestored();
  });
  const error = after.error ?? (comparable ? before.error : undefined);
  const facts = after.data && describeSettings(after.data.config, names, defaults);
  const undone = facts
    ? compareSettings(describeSettings(settingsFromAgent(agent, defaults), names, defaults), facts)
    : [];
  const presetChanges =
    after.data &&
    canonicalJsonString(presetOf(agent.presetDefaults)) !==
      canonicalJsonString(presetOf(after.data.config.presetDefaults));
  const changes =
    comparable && facts && before.data
      ? compareSettings(describeSettings(before.data.config, names, defaults), facts)
      : undefined;
  return (
    <section aria-label={`Version ${chosen.revision}`} className="grid min-w-0 flex-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-fg">
          {comparable ? `Version ${previous.revision} to version ${chosen.revision}` : `Version ${chosen.revision}`}
        </h2>
        {readable && chosen.revision !== agent.revision ? (
          <span className="flex flex-wrap gap-2">
            {agent.lifecycleStatus === "archived" ? null : (
              <Button
                size="sm"
                onClick={() => {
                  test.setValue((setup) =>
                    withCandidate(versionCandidate(agent, chosen.revision))(
                      withCandidate(savedCandidate(agent))(setup),
                    ),
                  );
                  navigate(TESTING_HREF);
                }}
              >
                Compare in Testing
              </Button>
            )}
            {agent.editable ? (
              <Button size="sm" disabled={!after.data} onClick={() => setReviewing(true)}>
                Restore version {chosen.revision}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
      <Dialog
        open={reviewing && Boolean(facts)}
        getReturnFocus={() => (restored.current ? restoredFocus() : null)}
        onOpenChange={(open) => {
          if (!restore.busy) setReviewing(open);
        }}
        title={`Restore version ${chosen.revision}?`}
        description={`This is what changes from version ${agent.revision}, which is in use now. It saves as version ${agent.revision + 1}.`}
      >
        <div className="grid gap-4">
          {undone.length ? <SettingsChanges changes={undone} /> : null}
          {presetChanges ? <p className="text-sm text-fg-secondary">Its composer preset changes too.</p> : null}
          {!undone.length && !presetChanges ? (
            <p className="text-sm text-fg-secondary">Its settings are the same as the version in use.</p>
          ) : null}
          {restore.error ? <Callout tone="error">{restore.error}</Callout> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button disabled={restore.busy} onClick={() => setReviewing(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={restore.busy}
              loadingLabel="Restoring…"
              onClick={() => void restore.run(chosen.revision)}
            >
              Restore
            </Button>
          </div>
        </div>
      </Dialog>
      {!readable ? (
        <p className="text-sm text-fg-secondary">
          This version is damaged or was saved by a newer release, so it can&apos;t be opened, compared or restored.
        </p>
      ) : error ? (
        <Callout announce={false} tone="error">
          {describeApiError(error).summary}
        </Callout>
      ) : !facts || (comparable && !changes) ? (
        <p className="text-sm text-fg-muted">Reading version {chosen.revision}…</p>
      ) : changes ? (
        changes.length ? (
          <SettingsChanges changes={changes} />
        ) : (
          <p className="text-sm text-fg-secondary">
            {chosen.changedFields.includes("presetDefaults")
              ? "Only the composer preset changed."
              : "These versions have the same settings."}
          </p>
        )
      ) : (
        <SettingsFacts facts={facts} />
      )}
    </section>
  );
}

const presetOf = (preset: AgentProfileRecord["presetDefaults"] | null) => JSON.parse(JSON.stringify(preset ?? {}));

function useRestore(agent: AgentProfileRecord, onRestored: () => void) {
  const access = useProjectAccess(JSON.stringify(["agent-restore", agent.agentId]));
  const client = useQueryClient();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(revision: number) {
    if (pending.current || !access.current()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await restoreAgentRevision(agent.agentId, revision, agent.updatedAt);
      if (!access.current()) return;
      client.setQueryData(agentKeys.one(agent.agentId), saved);
      void client.invalidateQueries({ queryKey: agentKeys.list() });
      await client.invalidateQueries({ queryKey: agentKeys.revisions(agent.agentId) });
      if (access.current()) onRestored();
    } catch (cause) {
      if (access.current()) {
        setError(describeApiError(cause).summary);
        void client.invalidateQueries({ queryKey: agentKeys.one(agent.agentId) });
      }
    } finally {
      pending.current = false;
      if (access.current()) setBusy(false);
    }
  }
  return { busy, error, run };
}
