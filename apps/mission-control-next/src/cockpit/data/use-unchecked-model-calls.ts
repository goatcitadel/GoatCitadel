import { useQuery } from "@tanstack/react-query";
import { fetchUncheckedModelCalls } from "@goatcitadel/mission-control-shared/api/model-call-checks";

export const uncheckedModelCallsKey = (workspaceId: string) => ["system", "unchecked-model-calls", workspaceId];

/** Where these calls are listed and answered. */
export const CALLS_TO_CHECK_ID = "calls-to-check";
export const CALLS_TO_CHECK_HREF = `/system/spend#${CALLS_TO_CHECK_ID}`;

/** The model calls of one workspace that may not have reached the provider, until the operator says what happened. */
export function useUncheckedModelCalls(workspaceId: string) {
  return useQuery({
    queryKey: uncheckedModelCallsKey(workspaceId),
    queryFn: () => fetchUncheckedModelCalls(workspaceId),
  });
}
