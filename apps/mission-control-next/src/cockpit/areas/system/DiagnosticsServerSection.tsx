import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  getGatewayCallerScopeRevision,
  subscribeGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { useOpsRuntimeSnapshot } from "@goatcitadel/mission-control-shared/hooks/useOpsRuntimeSnapshot";
import { Section } from "../../ui/Section";
import { RuntimeServerSection } from "./RuntimeServerSection";

/** The server's own state arrives with every runtime read, so nothing extra is asked for. */
const NO_EXTRA_SOURCES = [] as const;

function ServerSnapshot({ refreshes }: { refreshes: number }) {
  const runtime = useOpsRuntimeSnapshot("runtime", { requestedSources: NO_EXTRA_SOURCES });
  const { reload } = runtime;
  const seen = useRef(refreshes);
  useEffect(() => {
    if (seen.current === refreshes) return;
    seen.current = refreshes;
    void reload();
  }, [refreshes, reload]);
  if (runtime.data) return <RuntimeServerSection data={runtime.data} runtime={runtime} />;
  return (
    <Section id="runtime-server" title="GoatCitadel server">
      {runtime.error ? (
        <p className="text-sm text-status-failed">Server details are unavailable: {runtime.error}</p>
      ) : (
        <p className="text-sm text-fg-muted">Loading server details…</p>
      )}
    </Section>
  );
}

/**
 * The server's process, checks and controls. Diagnostics is the only page that has them. It remounts on any change of
 * access, Citadel or workspace, so no open confirmation outlives it. `refreshes` counts the page's Refresh presses.
 */
export function DiagnosticsServerSection({
  workspaceId,
  citadelId,
  refreshes,
}: {
  workspaceId: string;
  citadelId: string | null | undefined;
  refreshes: number;
}) {
  const callerRevision = useSyncExternalStore(subscribeGatewayCallerScope, getGatewayCallerScopeRevision, () => 0);
  const access = useProjectAccess(JSON.stringify(["system-server", citadelId, workspaceId, callerRevision]));
  return <ServerSnapshot key={access.identity} refreshes={refreshes} />;
}
