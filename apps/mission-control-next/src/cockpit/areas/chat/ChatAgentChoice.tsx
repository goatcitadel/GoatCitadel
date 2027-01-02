import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, CircleAlert, UserRoundX } from "lucide-react";
import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useConfiguredProviders } from "../../data/use-model-label";
import { cn } from "../../lib/cn";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { cockpitInputClass } from "../../ui/input-class";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { AgentIconTile } from "../agents/AgentIconTile";
import { agentLook, agentProblem } from "../agents/agent-view";
import { AGENTS_HREF } from "../agents/agents-links";
import { agentListQuery } from "../agents/agents-queries";
import { groupAgents } from "./chat-agents";
import type { ComposerProps } from "./ChatTextComposer.types";

/** Fewer fit on the screen at once, where a search box would only be in the way. */
const SEARCH_FROM = 9;

/** The agent the next message uses. An archived or deleted one says so, because the Gateway refuses the message. */
export function ChatAgentChip({ props, agentId }: { props: ComposerProps; agentId: string }) {
  const agents = useQuery(agentListQuery());
  const agent = agents.data?.items.find((entry) => entry.agentId === agentId);
  const unavailable = agents.data && agent?.lifecycleStatus !== "active";
  const name = agent?.name ?? (agents.data ? "Deleted agent" : "Agent");
  const label = unavailable ? `${name} can't be used` : name;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`Agent: ${label}`}
      title={unavailable ? "Choose another agent before you send a message." : "Your next message uses this agent."}
      onClick={props.onChooseAgent}
      className="inline-flex min-h-8 max-w-full min-w-0 items-center gap-1.5 rounded-md border border-line-control px-2 text-sm text-fg-secondary hover:border-fg max-sm:my-1 max-sm:min-h-11 max-sm:px-3"
    >
      {unavailable ? (
        <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-status-waiting" />
      ) : agent ? (
        <AgentIconTile {...agentLook(agent)} small className="size-5 [&>svg]:size-3.5" />
      ) : null}
      <span className="max-w-48 truncate">{label}</span>
    </button>
  );
}

export function ChatAgentDialog({ props, onClose }: { props: ComposerProps; onClose: () => void }) {
  const agents = useQuery(agentListQuery());
  const providers = useConfiguredProviders();
  const [search, setSearch] = useState("");
  const opener = useRef(document.activeElement);
  const { session, projects } = props.projectSwitchContext ?? {};
  const project = projects?.find((entry) => entry.projectId === session?.projectId);
  const groups = groupAgents(agents.data?.items ?? [], project, search);
  const active = agents.data?.items.filter((agent) => agent.lifecycleStatus === "active").length ?? 0;
  const choose = (agentId: string | null) => {
    if (agentId !== (props.currentAgentId ?? null)) props.onSetAgent?.(agentId);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Choose an agent"
      description="Your next message uses it. A reply in progress keeps the agent it started with."
      // The menu row that opened this is gone by now, and so is the chip after choosing no agent.
      getReturnFocus={() =>
        opener.current instanceof HTMLElement && opener.current.isConnected && opener.current !== document.body
          ? opener.current
          : props.composerRef.current
      }
    >
      <div className="grid gap-3">
        {active >= SEARCH_FROM ? (
          <input
            type="search"
            aria-label="Search agents"
            placeholder="Search agents"
            className={cockpitInputClass}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        ) : null}
        <div className="max-h-[50dvh] overflow-y-auto">
          {search.trim() ? null : (
            <AgentChoice
              name="No agent"
              summary="Goatherder answers, as in any chat."
              chosen={!props.currentAgentId}
              onChoose={() => choose(null)}
            />
          )}
          {groups.map((group) => (
            <section key={group.label} aria-label={group.label}>
              <h3 className="px-2 pt-3 pb-1 text-xs font-medium text-fg-muted">{group.label}</h3>
              {group.agents.map((agent) => (
                <AgentChoice
                  key={agent.agentId}
                  agent={agent}
                  name={agent.name}
                  summary={agent.summary}
                  problem={agentProblem(agent, providers)?.reason}
                  chosen={agent.agentId === props.currentAgentId}
                  onChoose={() => choose(agent.agentId)}
                />
              ))}
            </section>
          ))}
          {agents.isPending ? <p className="p-2 text-sm text-fg-muted">Loading your agents…</p> : null}
          {agents.data && search.trim() && !groups.length ? (
            <p className="p-2 text-sm text-fg-muted">No agent matches.</p>
          ) : null}
          {agents.error && !agents.data ? (
            <div className="space-y-2 p-2 text-sm">
              <p>Your agents couldn&apos;t load. {describeApiError(agents.error).summary}</p>
              <Button size="sm" loading={agents.isFetching} onClick={() => void agents.refetch()}>
                Retry
              </Button>
            </div>
          ) : null}
        </div>
        <NativeOwnerLink
          scope="chat-agents"
          href={AGENTS_HREF}
          onNavigate={onClose}
          className="flex min-h-6 items-center text-sm"
        >
          Manage agents
        </NativeOwnerLink>
      </div>
    </Dialog>
  );
}

function AgentChoice({
  agent,
  name,
  summary,
  problem,
  chosen,
  onChoose,
}: {
  agent?: AgentProfileRecord;
  name: string;
  summary: string;
  /** Why the Gateway would refuse it. */
  problem?: string;
  chosen: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={chosen}
      disabled={Boolean(problem)}
      onClick={onChoose}
      className="flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left enabled:hover:bg-sunken"
    >
      {agent ? (
        <AgentIconTile {...agentLook(agent)} small />
      ) : (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-sunken text-fg-muted">
          <UserRoundX aria-hidden="true" className="size-4" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-fg">{name}</span>
        <span className={cn("block text-xs text-fg-secondary", !problem && "truncate")}>
          {problem ? `Can't be used. ${problem}` : summary}
        </span>
      </span>
      {chosen ? <Check aria-hidden="true" className="size-4 shrink-0 text-accent" /> : null}
    </button>
  );
}
