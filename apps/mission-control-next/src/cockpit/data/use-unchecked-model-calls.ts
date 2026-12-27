import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  fetchUncheckedModelCallCount,
  fetchUncheckedModelCalls,
} from "@goatcitadel/mission-control-shared/api/model-call-checks";

/** The list of one workspace. Its count is kept under the same prefix, so invalidating the list reads both again. */
export const uncheckedModelCallsKey = (workspaceId: string) => ["system", "unchecked-model-calls", workspaceId];

/** Where these calls are listed and answered. */
export const CALLS_TO_CHECK_ID = "calls-to-check";
export const CALLS_TO_CHECK_HREF = `/system/spend#${CALLS_TO_CHECK_ID}`;

// No event says that a call lost its answer or was settled, so an open page reads again, as it does for costs.
const CHECK_MS = 60_000;

/** The model calls of one workspace that may not have reached the provider, until the operator says what happened. */
export function useUncheckedModelCalls(workspaceId: string) {
  return useInfiniteQuery({
    queryKey: uncheckedModelCallsKey(workspaceId),
    queryFn: ({ pageParam }) => fetchUncheckedModelCalls(workspaceId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (part) => part.nextCursor,
    refetchInterval: CHECK_MS,
  });
}

export function useUncheckedModelCallCount(workspaceId: string) {
  return useQuery({
    queryKey: [...uncheckedModelCallsKey(workspaceId), "count"],
    queryFn: () => fetchUncheckedModelCallCount(workspaceId),
    refetchInterval: CHECK_MS,
  });
}
