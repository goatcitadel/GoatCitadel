import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import {
  fetchAgentTest,
  fetchAgentTestCases,
  fetchAgentTests,
} from "@goatcitadel/mission-control-shared/api/agent-tests";
import { queryKeys, type TopicKey } from "../../../data/query-keys";

const all = (): TopicKey => [...queryKeys.agentsAll(), "tests"];

export const testKeys = {
  runs: (workspaceId: string): TopicKey => [...all(), "runs", workspaceId],
  run: (runId: string): TopicKey => [...all(), "run", runId],
  cases: (workspaceId: string): TopicKey => [...all(), "cases", workspaceId],
  estimate: (input: unknown): TopicKey => [...all(), "estimate", JSON.stringify(input)],
};

/** A test isn't announced while it goes on, so an open one is read again until it ends. */
export const testRunQuery = (runId: string) =>
  queryOptions({
    queryKey: testKeys.run(runId),
    queryFn: ({ signal }) => fetchAgentTest(runId, { signal }),
    staleTime: 0,
    refetchInterval: ({ state }) => (state.data?.status === "running" ? 2_000 : false),
  });

export const testRunsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: testKeys.runs(workspaceId),
    queryFn: ({ signal }) => fetchAgentTests(workspaceId, { signal }),
    staleTime: 0,
    refetchInterval: ({ state }) => (state.data?.items.some((run) => run.status === "running") ? 5_000 : false),
  });

export const testCasesQuery = (workspaceId: string) =>
  infiniteQueryOptions({
    queryKey: testKeys.cases(workspaceId),
    queryFn: ({ pageParam, signal }) =>
      fetchAgentTestCases(workspaceId, { signal, ...(pageParam ? { after: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.next,
  });
