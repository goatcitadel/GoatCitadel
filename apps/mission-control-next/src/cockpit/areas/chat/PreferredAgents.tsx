import { useQuery } from "@tanstack/react-query";
import { ArrowUp, X } from "lucide-react";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { IconButton } from "../../ui/IconButton";
import { cockpitInputClass } from "../../ui/input-class";
import { agentListQuery } from "../agents/agents-queries";

/** An agent's name as it is now. A project keeps only the ID, so one can be archived or deleted since. */
function useAgentNames() {
  const agents = useQuery(agentListQuery());
  const items = agents.data?.items;
  return {
    failed: agents.isError,
    retry: () => void agents.refetch(),
    loading: agents.isPending,
    active: items?.filter((agent) => agent.lifecycleStatus === "active") ?? [],
    nameOf: (agentId: string) => {
      if (!items) return agents.error ? "Name not available" : "Loading…";
      const agent = items.find((entry) => entry.agentId === agentId);
      if (!agent) return "An agent you deleted";
      return agent.lifecycleStatus === "active" ? agent.name : `${agent.name} (archived)`;
    },
  };
}

/** The agents Chat lists first in this project. The list only changes the order; nobody starts work from it. */
export function PreferredAgentsField({
  value,
  disabled,
  onChange,
}: {
  value: readonly string[];
  disabled: boolean;
  onChange: (agentIds: string[]) => void;
}) {
  const { active, nameOf, failed, loading, retry } = useAgentNames();
  const choices = active.filter((agent) => !value.includes(agent.agentId));
  return (
    <div className="grid gap-2">
      <Field label="Preferred agents" help="Chat lists these first in this project. None of them starts on its own.">
        {(props) => (
          <select
            {...props}
            className={cockpitInputClass}
            value=""
            disabled={disabled || !choices.length}
            onChange={(event) => onChange([...value, event.target.value])}
          >
            <option value="">
              {choices.length
                ? "Add an agent"
                : loading
                  ? "Loading your agents…"
                  : failed
                    ? "Agents not available"
                    : "No more agents to add"}
            </option>
            {choices.map((agent) => (
              <option key={agent.agentId} value={agent.agentId}>
                {agent.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {failed ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
          <span>{active.length ? "This list may be out of date." : "Your agents couldn't be loaded."}</span>
          <Button size="sm" onClick={retry}>
            Try again
          </Button>
        </div>
      ) : null}
      {value.length ? (
        <ol aria-label="Preferred agents, in order" className="grid gap-1">
          {value.map((agentId, index) => (
            <li
              key={agentId}
              className="flex min-h-9 items-center gap-1 rounded-md border border-line-subtle pl-3 text-sm max-sm:min-h-11"
            >
              <span className="min-w-0 flex-1 truncate">{nameOf(agentId)}</span>
              <IconButton
                label={`Move ${nameOf(agentId)} up`}
                icon={<ArrowUp aria-hidden="true" className="size-4" />}
                disabled={disabled || index === 0}
                onClick={() => {
                  const others = value.filter((entry) => entry !== agentId);
                  onChange([...others.slice(0, index - 1), agentId, ...others.slice(index - 1)]);
                }}
              />
              <IconButton
                label={`Remove ${nameOf(agentId)}`}
                icon={<X aria-hidden="true" className="size-4" />}
                disabled={disabled}
                onClick={() => onChange(value.filter((entry) => entry !== agentId))}
              />
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

export function PreferredAgentsLine({ agentIds }: { agentIds: readonly string[] }) {
  const { nameOf } = useAgentNames();
  return <p className="break-words text-sm">Preferred agents: {agentIds.map(nameOf).join(", ")}</p>;
}
