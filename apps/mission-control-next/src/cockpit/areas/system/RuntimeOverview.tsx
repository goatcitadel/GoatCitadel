import { useEffect } from "react";
import { useOpsRuntimeSnapshot } from "@goatcitadel/mission-control-shared/hooks/useOpsRuntimeSnapshot";
import { buildSectionDegradedSources, sourceFailed } from "../../../features/native-routes/ops/runtime-overview-model";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaHeader } from "../../ui/AreaHeader";
import { PageRefresh } from "../../ui/PageRefresh";
import { AREA_PAGE } from "../../ui/area-layout";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { StatusBadge } from "../../ui/StatusBadge";
import { TimeText } from "../../ui/TimeText";
import { RuntimeModelPerformance } from "./RuntimeModelPerformance";
import { RuntimeRecordSections } from "./RuntimeRecordSections";
import { RUNTIME_SOURCE_LABELS, runtimeSectionForHash } from "./runtime-page-model";
import { SystemOwnerLink } from "./SystemOwnerLink";

const REQUESTED_SOURCES = ["llamaCpp", "mcpServers", "runtimeMeasurements", "localEngines", "evalProofRuns"] as const;

/** System › Runtime: local models, integrations and measured performance, each in its own words. */
export function RuntimeOverview({ workspaceId, sessionId }: { workspaceId: string; sessionId?: string }) {
  const runtime = useOpsRuntimeSnapshot("runtime", { requestedSources: REQUESTED_SOURCES });
  const { hash } = useCockpitRoute();
  const data = runtime.data;
  const loaded = Boolean(data);
  // Health and old bookmarks link to Classic anchors; land them on the native section that holds them now.
  useEffect(() => {
    if (!loaded) return;
    const target = runtimeSectionForHash(hash);
    if (target) document.getElementById(target)?.scrollIntoView?.({ block: "start" });
  }, [hash, loaded]);
  const degraded = data ? buildSectionDegradedSources(data, "runtime") : [];
  // The model-performance sources are not in the shared list above; each says it is unavailable in its own section.
  const readFailed =
    Boolean(runtime.error) ||
    degraded.length > 0 ||
    (data ? REQUESTED_SOURCES.some((source) => sourceFailed(data, source)) : false);
  return (
    <section className={AREA_PAGE}>
      <AreaHeader
        title="Runtime"
        description="Local models that GoatCitadel starts and stops, configured integrations, and measured performance."
        actions={
          <>
            {runtime.isStale ? <StatusBadge status={{ label: "Data stale", tone: "waiting" }} /> : null}
            <PageRefresh
              live={!runtime.isStale && !readFailed}
              busy={runtime.loading}
              onRefresh={() => void runtime.reload()}
            />
          </>
        }
      >
        {runtime.lastFetchedAt ? (
          <p className="mt-1 text-xs text-fg-muted">
            <TimeText value={runtime.lastFetchedAt} prefix="Updated" />
          </p>
        ) : null}
      </AreaHeader>
      {runtime.loading && !data ? <p className="text-sm text-fg-muted">Loading runtime…</p> : null}
      {runtime.error && !data ? (
        <EmptyState
          tone="error"
          title="Runtime unavailable"
          description={runtime.error}
          action={<Button onClick={() => void runtime.reload()}>Try again</Button>}
        />
      ) : null}
      {data ? (
        <>
          {degraded.length ? (
            <details className="text-sm text-fg-secondary">
              <summary className="cursor-pointer font-medium">
                {degraded.length} runtime {degraded.length === 1 ? "source is" : "sources are"} unavailable
              </summary>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                {degraded.map((item) => (
                  <li key={item.source}>
                    {RUNTIME_SOURCE_LABELS[item.source] ?? "Runtime source"}: {item.message}
                  </li>
                ))}
              </ul>
              <p className="mt-2">What these sources report reads Unknown below until they answer again.</p>
            </details>
          ) : null}
          <RuntimeRecordSections data={data} workspaceId={workspaceId} />
          <RuntimeModelPerformance data={data} />
          {sessionId ? (
            <SystemOwnerLink
              href={`/system/sessions?sessionId=${encodeURIComponent(sessionId)}`}
              scope={[workspaceId, sessionId]}
            >
              Open the session in System › Sessions
            </SystemOwnerLink>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
