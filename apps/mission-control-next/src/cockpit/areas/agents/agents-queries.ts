import { agentKeys } from "./agent-keys";
import { queryOptions } from "@tanstack/react-query";
import {
  fetchAgent,
  fetchAgentRevision,
  fetchAgentRuntimePreview,
  fetchAgents,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";

/** More than the Gateway's built-in roles and any list a person would keep by hand; the page says when it is full. */
export const AGENT_LIST_LIMIT = 1000;

export const agentListQuery = () =>
  queryOptions({
    queryKey: agentKeys.list(),
    queryFn: ({ signal }) => fetchAgents("all", AGENT_LIST_LIMIT, { signal }),
    // Saving an agent is announced, but a run starting or ending is not, and the list shows both.
    refetchInterval: 45_000,
  });

/** Always read again on opening: a save is refused when the agent changed since this read. */
export const agentQuery = (agentId: string) =>
  queryOptions({ queryKey: agentKeys.one(agentId), queryFn: () => fetchAgent(agentId), staleTime: 0 });

export const agentEffectiveQuery = (agentId: string, enabled = true) =>
  queryOptions({
    queryKey: agentKeys.effective(agentId),
    enabled,
    queryFn: ({ signal }) => fetchAgentRuntimePreview(agentId, { signal }),
    staleTime: 0,
  });

export const agentRevisionQuery = (agentId: string, revision: number) =>
  queryOptions({
    queryKey: agentKeys.revision(agentId, revision),
    queryFn: ({ signal }) => fetchAgentRevision(agentId, revision, { signal }),
    staleTime: Infinity,
  });
