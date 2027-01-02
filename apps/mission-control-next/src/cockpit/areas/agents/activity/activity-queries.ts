import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { AGENT_RUN_ENDED_STATUSES, type AgentRun } from "@goatcitadel/contracts";
import { fetchAgentActivity, fetchAgentRun } from "@goatcitadel/mission-control-shared/api/agent-activity";
import { queryKeys, type TopicKey } from "../../../data/query-keys";
import { toFilters, type ActivityView } from "./activity-filters";

const all = (): TopicKey => [...queryKeys.agentsAll(), "activity"];

export const activityKeys = {
  lists: (workspaceId: string): TopicKey => [...all(), "list", workspaceId],
  run: (workspaceId: string, executionId: string): TopicKey => [...all(), "run", workspaceId, executionId],
};

export const isGoingOn = ({ status }: Pick<AgentRun, "status">) =>
  !AGENT_RUN_ENDED_STATUSES.includes(status) && status !== "no_record";

/** Nothing announces a run's progress, so the page reads it again: often while one goes on, rarely otherwise. */
export const activityQuery = (workspaceId: string, view: ActivityView) =>
  infiniteQueryOptions({
    queryKey: [...activityKeys.lists(workspaceId), JSON.stringify(view)],
    queryFn: ({ pageParam, signal }) =>
      fetchAgentActivity(workspaceId, toFilters(view), { signal, ...(pageParam ? { after: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.next,
    staleTime: 0,
    // The filters keep their choices, and the page its place, while a changed filter loads.
    placeholderData: (previous) => previous,
    refetchInterval: ({ state }) => (state.data?.pages.some(({ items }) => items.some(isGoingOn)) ? 10_000 : 45_000),
  });

export const agentRunQuery = (workspaceId: string, executionId: string) =>
  queryOptions({
    queryKey: activityKeys.run(workspaceId, executionId),
    queryFn: ({ signal }) => fetchAgentRun(workspaceId, executionId, { signal }),
    staleTime: 0,
    refetchInterval: ({ state }) => (state.data && isGoingOn(state.data) ? 3_000 : false),
  });
