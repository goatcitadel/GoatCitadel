import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { CodeModeReadiness } from "@goatcitadel/contracts";
import { fetchCodeModeReadiness } from "@goatcitadel/mission-control-shared/api/client";

export const CODE_MODE_READINESS_KEY = ["code-mode", "readiness"] as const;

/** Whether Code Mode can run now. Read only while a request waits for the operator, so a quiet transcript asks nothing. */
export function useCodeModeReadiness(enabled: boolean) {
  return useQuery<CodeModeReadiness>({
    queryKey: CODE_MODE_READINESS_KEY,
    queryFn: () => fetchCodeModeReadiness(),
    enabled,
    staleTime: 0,
  });
}

/** What the row may offer: run, turn Code Mode on and run, Deny only, or nothing until it knows. */
export type ReadinessState = "checking" | "failed" | "ready" | "off" | "unsupported";

/**
 * Code Mode readiness for the buttons. Only an answer read since this row mounted counts: a cached one from an earlier
 * request may predate Code Mode being turned on or off. A failed read offers no run (the server would only refuse it
 * and spend the approval), and a host that can't run the sandbox is never offered the switch.
 */
export function readinessState(query: UseQueryResult<CodeModeReadiness>): ReadinessState {
  if (query.isError) return query.isFetching ? "checking" : "failed"; // refetch-guard: allow a failed read has no record to keep
  if (!query.isFetchedAfterMount || !query.data) return "checking";
  const { reason, sandboxSupported } = query.data;
  if (reason === "sandbox_unsupported" || sandboxSupported === false) return "unsupported";
  return reason === "code_mode_off" || reason === "sandbox_off" ? "off" : "ready";
}
