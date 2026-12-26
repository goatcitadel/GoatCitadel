import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ModelComparisonRun } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import {
  createModelComparison,
  fetchModelComparison,
  listModelComparisons,
  runModelComparison,
} from "@goatcitadel/mission-control-shared/api/model-comparisons";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { readComparisonRequest } from "./prompt-pack-comparison";
import type { PromptPackGo } from "./PromptPackLink";
import type { PromptPacksState } from "./prompt-pack-state";

const LISTS = "prompt-pack-comparisons";
const CHECK_EVERY_MS = 3_000;

type Runs = ModelComparisonRun[];

/** A pack's comparisons, the newest first. They are read again by themselves while one is getting its answers. */
export function useComparisons(workspaceId: string, packId: string, limit: number) {
  const access = useProjectAccess(workspaceId);
  return useQuery<Runs>({
    queryKey: [LISTS, access.identity, packId, limit],
    queryFn: async () => (await listModelComparisons(limit, packId)).items,
    retry: false,
    // A longer list keeps the shorter one on the page until it is here.
    placeholderData: (shown, previous) => (previous?.queryKey[2] === packId ? shown : undefined),
    refetchInterval: ({ state }) => (state.data?.some((run) => run.status === "running") ? CHECK_EVERY_MS : false),
  });
}

/** One comparison, read again by itself while it is getting its answers. */
export function useComparison(workspaceId: string, packId: string, comparisonId: string) {
  const access = useProjectAccess(workspaceId);
  const client = useQueryClient();
  const queryKey = ["prompt-pack-comparison", access.identity, comparisonId];
  const lists = { queryKey: [LISTS, access.identity] };
  /** A pack's list is shown as it was on the way back to it, so it follows what is seen here. */
  const list = (change: (run: ModelComparisonRun) => ModelComparisonRun) =>
    client.setQueriesData<Runs>(lists, (runs) =>
      runs?.map((run) => (run.comparisonId === comparisonId ? change(run) : run)),
    );
  const { data, error, isFetching, refetch } = useQuery<ModelComparisonRun>({
    queryKey,
    queryFn: async ({ signal }) => {
      const run = await fetchModelComparison(comparisonId);
      if (!signal.aborted) list(() => run);
      return run;
    },
    retry: false,
    refetchInterval: ({ state }) => (state.data?.status === "running" ? CHECK_EVERY_MS : false),
  });
  const gone = (isApiRequestError(error) && error.status === 404) || Boolean(data && data.packId !== packId);
  return {
    run: gone ? undefined : data,
    gone,
    error,
    reading: isFetching,
    read: () => void refetch(),
    /** False once this page is closed, or someone else signed in. */
    current: access.current,
    /** Shows what a request answered. A read that began before it would bring back what was there earlier. */
    show: async (change: (run: ModelComparisonRun) => ModelComparisonRun) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData<ModelComparisonRun>(queryKey, (run) => run && change(run));
      list(change);
    },
    /** Takes it off the lists once it is deleted. */
    forget: () =>
      client.setQueriesData<Runs>(lists, (runs) => runs?.filter((run) => run.comparisonId !== comparisonId)),
  };
}

/** "Judge them myself": sets a comparison up from what is written in the form, starts it, and opens its page. */
export function useStartComparison({
  state,
  workspaceId,
  packId,
  go,
}: {
  state: PromptPacksState;
  workspaceId: string;
  packId: string;
  go: PromptPackGo;
}) {
  const access = useProjectAccess(workspaceId);
  const client = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState<{ written: string; problem: string }>();
  // What was wrong is about what was written then, so it goes away as soon as that changes.
  const written = JSON.stringify([packId, state.benchmarkTestCodes, state.benchmarkProvidersInput]);
  const refuse = (problem: string) => setRefused({ written, problem });

  const start = async () => {
    const { request, problem } = readComparisonRequest({
      packId,
      codes: state.benchmarkTestCodes,
      models: state.benchmarkProvidersInput,
      tests: state.tests,
      providerIds: state.providerIds,
      executionStyle: state.executionStyle,
    });
    if (!request) return refuse(problem);
    setRefused(undefined);
    setStarting(true);
    try {
      const created = await createModelComparison(request);
      // It is set up either way. When only this fails, its page says it is not started and can start it.
      const run = await runModelComparison(created.comparisonId).catch(() => created);
      client.setQueriesData<Runs>({ queryKey: [LISTS, access.identity, packId] }, (runs) => runs && [run, ...runs]);
      if (access.current()) go({ packId, comparisonId: created.comparisonId });
    } catch (error) {
      if (access.current()) refuse(describeApiError(error).summary);
    } finally {
      if (access.current()) setStarting(false);
    }
  };
  return { start, starting, problem: refused?.written === written ? refused.problem : undefined };
}
