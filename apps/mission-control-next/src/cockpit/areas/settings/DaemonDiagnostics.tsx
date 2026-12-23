import { useQuery } from "@tanstack/react-query";
import { fetchDaemonStatus } from "@goatcitadel/mission-control-shared/api/client";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { formatSeconds } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { SERVER_INSPECT_PATH } from "../system/health-overview";
import { DAEMON_STATE_LABELS } from "./settings-vocabulary";

/** Whether the server runs, and the way to its details: System › Diagnostics is the one page that has them. */
export function DaemonDiagnostics() {
  const daemon = useQuery({ queryKey: ["settings", "daemon-diagnostics"], queryFn: fetchDaemonStatus });
  const status = daemon.isError ? undefined : daemon.data;
  return (
    <section
      id="gateway-daemon"
      aria-labelledby="gateway-daemon-title"
      className="mt-4 space-y-3 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0 text-sm text-fg-secondary"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3 id="gateway-daemon-title" className="text-base font-semibold text-fg">
          GoatCitadel process
        </h3>
        <Button size="sm" disabled={daemon.isFetching} onClick={() => void daemon.refetch()}>
          Refresh process status
        </Button>
      </div>
      {daemon.isLoading ? <p role="status">Loading process status…</p> : null}
      {daemon.isError ? <p role="alert">{describeApiError(daemon.error).summary}</p> : null}
      {status ? (
        <p>
          {DAEMON_STATE_LABELS[status.state] ?? "Unknown"}
          {status.state === "running" && Number.isFinite(status.uptimeSeconds)
            ? ` · up ${formatSeconds(status.uptimeSeconds)}`
            : ""}
        </p>
      ) : null}
      <p>
        Its checks, process details and how to start, stop or restart it are in{" "}
        <NativeOwnerLink href={SERVER_INSPECT_PATH} scope="settings-server-details" className="font-medium underline">
          System › Diagnostics
        </NativeOwnerLink>
        .
      </p>
    </section>
  );
}
