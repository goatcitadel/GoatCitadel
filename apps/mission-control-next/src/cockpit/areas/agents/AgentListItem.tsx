import { Ellipsis, TriangleAlert } from "lucide-react";
import type { AgentProfileRecord } from "@goatcitadel/contracts";
import { cn } from "../../lib/cn";
import { useModelLabel } from "../../data/use-model-label";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../ui/Menu";
import { StatusBadge } from "../../ui/StatusBadge";
import { TimeText } from "../../ui/TimeText";
import { AgentIconTile } from "./AgentIconTile";
import { agentLook, agentProblem, agentStatus, describeSkills, describeUse, lastUsed } from "./agent-view";

export interface AgentActions {
  onOpen: (agent: AgentProfileRecord) => void;
  onHistory: (agent: AgentProfileRecord) => void;
  onActivity: (agent: AgentProfileRecord) => void;
  onTest: (agent: AgentProfileRecord) => void;
  onDuplicate: (agent: AgentProfileRecord) => void;
  onExport: (agent: AgentProfileRecord) => void;
  onArchive: (agent: AgentProfileRecord) => void;
}

type ModelProviders = Parameters<typeof agentProblem>[1];

export interface AgentListItemProps extends AgentActions {
  agent: AgentProfileRecord;
  providers: ModelProviders;
  layout: "cards" | "list";
  busy: boolean;
}

/**
 * One agent as a row card, or as a line in the compact list. Its name is the button that opens it: the card holds a
 * menu too, so the card itself isn't a click target.
 */
export function AgentListItem({ agent, providers, layout, busy, ...actions }: AgentListItemProps) {
  const trouble = agentProblem(agent, providers);
  const problem = trouble?.reason;
  const status = agentStatus(agent, trouble);
  const named = useModelLabel(agent.model?.providerId, agent.model?.model, Boolean(agent.model?.model));
  const model = agent.model?.model ? named : "Your default model";
  const badge = (
    <span title={status.tone === "waiting" ? problem : undefined} className="shrink-0">
      <StatusBadge status={status} icon={status.tone === "waiting" ? TriangleAlert : undefined} />
    </span>
  );
  const name = (
    <button
      type="button"
      onClick={() => actions.onOpen(agent)}
      className={cn(
        "max-w-full rounded-sm text-left font-semibold text-fg hover:text-accent hover:underline max-sm:min-h-11",
        layout === "list" ? "min-w-0 truncate" : "wrap-anywhere",
      )}
    >
      {agent.name}
    </button>
  );
  const used = agent.runCount ? (
    <>
      {describeUse(agent)}, <TimeText value={lastUsed(agent)} prefix="last" />
    </>
  ) : (
    describeUse(agent)
  );
  if (layout === "list")
    return (
      <li className="flex min-w-0 items-center gap-3 py-1.5">
        <AgentIconTile {...agentLook(agent)} small />
        <span className="flex min-w-0 flex-1 items-baseline gap-2 text-sm max-sm:items-center">
          {name}
          <span className="min-w-0 flex-1 truncate text-fg-muted">{agent.title}</span>
        </span>
        <span className="hidden w-44 truncate text-xs text-fg-muted md:block">{model}</span>
        <span className="hidden w-40 truncate text-xs text-fg-muted md:block">{used}</span>
        <span className="flex shrink-0 justify-end md:w-40">{badge}</span>
        <AgentMenu agent={agent} busy={busy} {...actions} />
      </li>
    );
  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-lg border border-line-subtle bg-raised p-3">
      <div className="flex min-w-0 items-start gap-3">
        <AgentIconTile {...agentLook(agent)} />
        <div className="min-w-0 flex-1">
          <h2 className="text-base">{name}</h2>
          <p className="text-sm text-fg-muted wrap-anywhere">{agent.title}</p>
        </div>
        {badge}
      </div>
      <p className="line-clamp-3 flex-1 text-sm text-fg-secondary wrap-anywhere">{agent.summary}</p>
      {problem ? <p className="text-sm text-status-waiting">{problem}</p> : null}
      <div className="flex min-w-0 items-end justify-between gap-2">
        <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
          <li>{agent.isBuiltin ? "Built in" : "Custom"}</li>
          <li className="wrap-anywhere">{model}</li>
          <li>{describeSkills(agent)}</li>
          <li>{used}</li>
        </ul>
        <AgentMenu agent={agent} busy={busy} {...actions} />
      </div>
    </li>
  );
}

function AgentMenu({
  agent,
  busy,
  onOpen,
  onTest,
  onHistory,
  onActivity,
  onDuplicate,
  onExport,
  onArchive,
}: AgentActions & { agent: AgentProfileRecord; busy: boolean }) {
  return (
    <Menu scopeKey={agent.agentId}>
      <MenuTrigger
        data-agent-menu={agent.agentId}
        aria-label={`More actions for ${agent.name}`}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-secondary transition-colors hover:bg-sunken hover:text-fg max-sm:size-11"
      >
        <Ellipsis aria-hidden="true" className="size-4" />
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem onSelect={() => onOpen(agent)}>{agent.editable ? "Edit" : "Open"}</MenuItem>
        {agent.lifecycleStatus === "archived" ? null : <MenuItem onSelect={() => onTest(agent)}>Test</MenuItem>}
        <MenuItem onSelect={() => onDuplicate(agent)}>Duplicate</MenuItem>
        <MenuItem onSelect={() => onActivity(agent)}>Activity</MenuItem>
        <MenuItem onSelect={() => onHistory(agent)}>History</MenuItem>
        <MenuItem onSelect={() => onExport(agent)}>Export</MenuItem>
        <MenuItem disabled={busy} onSelect={() => onArchive(agent)}>
          {agent.lifecycleStatus === "archived" ? "Restore" : "Archive"}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
