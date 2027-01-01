import { queryOptions } from "@tanstack/react-query";
import {
  fetchAgent,
  fetchAgentRevision,
  fetchAgentRuntimePreview,
  fetchAgents,
} from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { queryKeys } from "../../data/query-keys";

/** More than the Gateway's built-in roles and any list a person would keep by hand; the page says when it is full. */
export const AGENT_LIST_LIMIT = 1000;

export const agentListQuery = () =>
  queryOptions({
    queryKey: queryKeys.agents(),
    queryFn: ({ signal }) => fetchAgents("all", AGENT_LIST_LIMIT, { signal }),
    // Saving an agent is announced, but a run starting or ending is not, and the list shows both.
    refetchInterval: 45_000,
  });

/** Always read again on opening: a save is refused when the agent changed since this read. */
export const agentQuery = (agentId: string) =>
  queryOptions({ queryKey: queryKeys.agent(agentId), queryFn: () => fetchAgent(agentId), staleTime: 0 });

export const agentEffectiveQuery = (agentId: string, enabled = true) =>
  queryOptions({
    queryKey: queryKeys.agentEffective(agentId),
    enabled,
    queryFn: ({ signal }) => fetchAgentRuntimePreview(agentId, { signal }),
    staleTime: 0,
  });

export const agentRevisionQuery = (agentId: string, revision: number) =>
  queryOptions({
    queryKey: queryKeys.agentRevision(agentId, revision),
    queryFn: ({ signal }) => fetchAgentRevision(agentId, revision, { signal }),
    staleTime: Infinity,
  });
