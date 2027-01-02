import type { AgentProfileRecord, ChatProjectRecord } from "@goatcitadel/contracts";
import { DEFAULT_LIST_VIEW, selectAgents } from "../agents/agent-view";

export interface AgentGroup {
  label: string;
  agents: AgentProfileRecord[];
}

/** The project's preferred agents in its own order, then the rest. One that was archived or deleted is left out. */
export function groupAgents(
  agents: readonly AgentProfileRecord[],
  project: Pick<ChatProjectRecord, "name" | "preferredAgentIds"> | undefined,
  search: string,
): AgentGroup[] {
  const found = selectAgents(agents, { ...DEFAULT_LIST_VIEW, search });
  const ids = project?.preferredAgentIds ?? [];
  const preferred = ids.flatMap((id) => found.find((agent) => agent.agentId === id) ?? []);
  const rest = found.filter((agent) => !preferred.includes(agent));
  return [
    { label: `Preferred in ${project?.name}`, agents: preferred },
    { label: preferred.length ? "Other agents" : "Agents", agents: rest },
  ].filter((group) => group.agents.length);
}
