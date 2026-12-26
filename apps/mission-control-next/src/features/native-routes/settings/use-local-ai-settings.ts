import { useState } from "react";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { fetchLocalAiReadiness } from "@goatcitadel/mission-control-shared/api/local-ai";
import { nativeLoad, nativeLoadIssues, useAsyncLoad } from "../shared/native-helpers";
import { assertLocalAiReadiness, groupLocalAiRecommendations, localAiModelKey } from "./local-ai-model";

/** Installation-scoped hardware, model fit and retained job reads. Setting up a model runs through llama.cpp setup. */
export function useLocalAiSettings() {
  const { activeCitadelId } = useUiPreferences();
  const scope = activeCitadelId ?? "";
  const [selected, setSelected] = useState<{ scope: string; key: string } | null>(null);
  const load = useAsyncLoad(async () => {
    const readiness = await nativeLoad(
      "Local AI readiness",
      fetchLocalAiReadiness().then(assertLocalAiReadiness),
      null,
    );
    return { scope, readiness: readiness.data, issues: nativeLoadIssues([readiness]) };
  }, [scope]);
  const data = !load.loading && !load.error && load.data?.scope === scope ? load.data : null;
  const readiness = data?.readiness ?? null;
  const recommendations = readiness?.recommendations ?? [];
  const selectedModelKey = selected?.scope === scope ? selected.key : "";
  const topRecommendation = selectedModelKey
    ? (recommendations.find((item) => localAiModelKey(item) === selectedModelKey) ?? null)
    : (recommendations[0] ?? null);
  return {
    loading: load.loading,
    error: load.error,
    data,
    readiness,
    reload: async () => {
      await load.reload();
    },
    recommendations,
    topRecommendation,
    setSelectedModelKey: (key: string) => setSelected({ scope, key }),
    recommendationRows: groupLocalAiRecommendations(recommendations),
    hasDetectedRuntime: readiness?.hardware.runtimes.some((runtime) => runtime.detected) ?? false,
    hasRegisteredEndpoint: Boolean(readiness?.endpoints.length),
    /** Only an API client can add these records; this version of the app has no control that does. */
    hasRetainedRecords: Boolean(
      readiness && readiness.downloads.length + readiness.serveJobs.length + readiness.endpoints.length > 0,
    ),
  };
}
