import type { DesktopUpdateStatus } from "@goatcitadel/contracts";
import { formatAbsoluteTime, plural } from "@goatcitadel/mission-control-shared/content/format";
import { channelAdvancedSetupHref, connectorSetupHref } from "../../app/routes";
import { currentGatewayHost } from "../../app/gateway-host-hint";
import type { BackupTrustState } from "./backup-trust";
import type { HealthCheck } from "./health-overview";
import {
  backupHealthCheck,
  BACKUP_INSPECT_PATH,
  SERVER_INSPECT_PATH,
  WORKERS_INSPECT_PATH,
  deriveHealthChecks,
} from "./health-overview";
import { firstRunModelSummary } from "../settings/first-run-model-summary";
import { projectFirstRunState } from "../settings/first-run-state";
import { retainedHealthObservations, staleHealthSources, type SystemHealthSources } from "./system-health-sources";

export const HEALTH_SOURCE_LABELS: Readonly<Record<keyof SystemHealthSources, string>> = {
  summary: "Health summary",
  llama: "Local models",
  npu: "NPU sidecar",
  connections: "Connections",
  channels: "Channels",
  workers: "Worker registry",
  onboarding: "Model setup",
};

function unknown(id: HealthCheck["id"], title: string, detail: string, inspectPath: string): HealthCheck {
  return { id, title, detail, inspectPath, status: { label: "Unknown", tone: "neutral" } };
}

/** Known to be off. Labelled plainly and kept out of the "could not be confirmed" summary. */
function notSetUp(
  id: HealthCheck["id"],
  title: string,
  detail: string,
  inspectPath: string,
  label = "Not set up",
): HealthCheck {
  return { id, title, detail, inspectPath, notSetUp: true, status: { label, tone: "neutral" } };
}

export function deriveSystemHealthChecks(
  sources: SystemHealthSources,
  updates: DesktopUpdateStatus | null,
  backupTrust?: BackupTrustState,
): HealthCheck[] {
  const checks = deriveCurrentSystemHealthChecks(sources, updates, backupTrust);
  const stale = staleHealthSources(sources);
  if (!stale.length) return checks;
  const earlier = deriveCurrentSystemHealthChecks(retainedHealthObservations(sources), updates, backupTrust);
  const affected: Record<keyof SystemHealthSources, readonly HealthCheck["id"][]> = {
    summary: ["gateway", "database", "service", "backups", "skill_cleanup"],
    llama: ["models"],
    npu: ["models"],
    connections: ["integrations", "channels"],
    channels: ["channels"],
    workers: ["remote_workers"],
    onboarding: ["default_model"],
  };
  return checks.map((check) => {
    const missing = stale.filter((source) => affected[source.name].includes(check.id));
    if (!missing.length || (check.id === "backups" && backupTrust && backupTrust !== "unknown")) return check;
    const observed = missing
      .map(
        ({ name, observedAt }) =>
          `${HEALTH_SOURCE_LABELS[name]}, checked ${observedAt ? formatAbsoluteTime(observedAt) : "at an unknown time"}`,
      )
      .join("; ");
    // Current actionable evidence remains authoritative even if another contributing source is stale.
    const actionable = check.status.tone === "waiting" || check.status.tone === "failed";
    return {
      ...check,
      notSetUp: false,
      status: actionable ? check.status : { label: "Stale", tone: "neutral" },
      // The current state stays in `detail`; the earlier result is a separate line, never joined into one sentence.
      lastKnown: `Last known (${observed}): ${earlier.find((item) => item.id === check.id)?.detail ?? "no earlier result is available."}`,
    };
  });
}

function deriveCurrentSystemHealthChecks(
  sources: SystemHealthSources,
  updates: DesktopUpdateStatus | null,
  backupTrust?: BackupTrustState,
): HealthCheck[] {
  const base =
    sources.summary.state === "current"
      ? deriveHealthChecks(sources.summary.value, backupTrust, currentGatewayHost())
      : [
          unknown("gateway", "Gateway", "The health summary could not be read.", SERVER_INSPECT_PATH),
          unknown(
            "database",
            "Database",
            "Database health could not be checked because the runtime summary is unavailable.",
            SERVER_INSPECT_PATH,
          ),
          unknown(
            "service",
            "Runtime service",
            "Service status could not be checked because the runtime summary is unavailable.",
            SERVER_INSPECT_PATH,
          ),
          backupTrust && backupTrust !== "unknown"
            ? backupHealthCheck(backupTrust, false)
            : unknown("backups", "Backups", "Backup verification status could not be checked.", BACKUP_INSPECT_PATH),
        ];

  const models = (() => {
    if (sources.llama.state === "deferred" || sources.npu.state === "deferred") return null;
    if (sources.llama.state !== "current" || sources.npu.state !== "current")
      return unknown(
        "models",
        "Managed local models",
        "At least one managed runtime status could not be read. Cloud provider health is separate.",
        "/settings/local-ai",
      );
    const enabled = [sources.llama.value, sources.npu.value].filter((runtime) => runtime.enabled);
    if (!enabled.length)
      return notSetUp(
        "models",
        "Managed local models",
        "No managed local runtime is enabled. Cloud provider health is separate.",
        "/settings/local-ai",
      );
    const unhealthy = enabled.filter((runtime) => runtime.processState === "error" || !runtime.healthy);
    return {
      id: "models",
      title: "Managed local models",
      inspectPath: "/settings/local-ai",
      detail: unhealthy.length
        ? `${unhealthy.length} enabled local ${unhealthy.length === 1 ? "runtime needs" : "runtimes need"} review.`
        : `${enabled.length} enabled managed local ${enabled.length === 1 ? "runtime reports" : "runtimes report"} healthy. Cloud providers are separate.`,
      status: unhealthy.length
        ? { label: "Needs review", tone: "failed" }
        : { label: "Reported healthy", tone: "done" },
    } satisfies HealthCheck;
  })();

  const defaultModel = (() => {
    const source = sources.onboarding;
    if (!source || source.state === "deferred") return null;
    if (source.state !== "current")
      return unknown("default_model", "Default model", "Model setup could not be read.", "/settings/first-run");
    const state = source.value;
    // A partial payload is unread setup, not an unset model.
    if (!state.settings?.llm)
      return unknown("default_model", "Default model", "Model setup could not be read.", "/settings/first-run");
    if (!state.settings.llm.activeProviderId || !state.settings.llm.activeModel)
      return {
        id: "default_model",
        title: "Default model",
        inspectPath: "/settings/first-run",
        detail: "No model is set up, so Chat can't answer yet. Open setup to choose one.",
        status: { label: "Not set up", tone: "waiting" },
      } satisfies HealthCheck;
    const summary = firstRunModelSummary(state);
    const firstRun = projectFirstRunState(state);
    if (!firstRun.providerReadinessReported)
      return unknown(
        "default_model",
        "Default model",
        "Whether its provider is ready was not reported.",
        "/settings/models",
      );
    if (!firstRun.modelReady)
      return {
        id: "default_model",
        title: "Default model",
        inspectPath: "/settings/models",
        detail: `New Chats use ${summary}, but its provider is not ready. Check the connection in Settings › Models.`,
        status: { label: "Needs review", tone: "waiting" },
      } satisfies HealthCheck;
    return {
      id: "default_model",
      title: "Default model",
      inspectPath: "/settings/models",
      detail: `New Chats use ${summary}.`,
      status: { label: "Ready", tone: "done" },
    } satisfies HealthCheck;
  })();

  const channels = (() => {
    if (sources.channels.state === "deferred") return null;
    if (sources.channels.state === "unavailable")
      return unknown("channels", "Channels", "Channel runtime status could not be read.", channelAdvancedSetupHref());
    const { enabledCount, checked } = sources.channels.value;
    if (!enabledCount)
      return notSetUp("channels", "Channels", "No channel connection is enabled.", channelAdvancedSetupHref());
    const ready = checked.filter((entry) => entry.runtime.state === "current" && entry.runtime.value.ready).length;
    const notReady = checked.filter((entry) => entry.runtime.state === "current" && !entry.runtime.value.ready).length;
    const missing = enabledCount - ready - notReady;
    if (notReady)
      return {
        id: "channels",
        title: "Channels",
        inspectPath: channelAdvancedSetupHref(),
        detail: `${notReady} enabled ${notReady === 1 ? "channel is" : "channels are"} not ready${missing ? `; ${missing} more could not be checked` : ""}.`,
        status: { label: "Needs review", tone: "waiting" },
      } satisfies HealthCheck;
    if (missing)
      return unknown(
        "channels",
        "Channels",
        `${ready} of ${enabledCount} enabled channel runtimes reported ready; the rest could not be checked.`,
        channelAdvancedSetupHref(),
      );
    return {
      id: "channels",
      title: "Channels",
      inspectPath: channelAdvancedSetupHref(),
      detail: `${enabledCount} enabled channel ${enabledCount === 1 ? "runtime reports" : "runtimes report"} ready.`,
      status: { label: "Ready", tone: "done" },
    } satisfies HealthCheck;
  })();

  const integrations = (() => {
    if (sources.connections.state === "deferred") return null;
    if (sources.connections.state !== "current")
      return unknown(
        "integrations",
        "Integrations",
        "Connection records could not be listed.",
        connectorSetupHref("integrations"),
      );
    const enabled = sources.connections.value.filter(
      (connection) => connection.enabled && connection.kind !== "channel",
    );
    if (!enabled.length)
      return notSetUp(
        "integrations",
        "Integrations",
        "No non-channel integration connection is enabled.",
        connectorSetupHref("integrations"),
      );
    const errors = enabled.filter((connection) => connection.status === "error").length;
    const disconnected = enabled.filter((connection) => connection.status === "disconnected").length;
    if (errors || disconnected)
      return {
        id: "integrations",
        title: "Integrations",
        inspectPath: connectorSetupHref("integrations"),
        detail: `${plural(errors, "connection error")} and ${plural(disconnected, "disconnected connection")} recorded.`,
        status: { label: "Needs review", tone: errors ? "failed" : "waiting" },
      } satisfies HealthCheck;
    return unknown(
      "integrations",
      "Integrations",
      `${plural(enabled.length, "enabled connection record")} ${enabled.length === 1 ? "has" : "have"} no error status. Live diagnostics were not run.`,
      connectorSetupHref("integrations"),
    );
  })();

  const workers = (() => {
    if (sources.workers.state === "deferred") return null;
    if (sources.workers.state === "unavailable")
      return unknown(
        "remote_workers",
        "Remote workers",
        "The scoped worker registry could not be read.",
        WORKERS_INSPECT_PATH,
      );
    const registry = sources.workers.value;
    const quarantined = registry.items.filter((item) => item.posture.value === "quarantined").length;
    if (quarantined)
      return {
        id: "remote_workers",
        title: "Remote workers",
        inspectPath: WORKERS_INSPECT_PATH,
        detail: `${quarantined} ${quarantined === 1 ? "worker is" : "workers are"} quarantined. Connection health is not supplied by this registry.`,
        status: { label: "Needs review", tone: "waiting" },
      } satisfies HealthCheck;
    if (!registry.items.length)
      return notSetUp(
        "remote_workers",
        "Remote workers",
        "No worker is registered in this workspace.",
        WORKERS_INSPECT_PATH,
      );
    return unknown(
      "remote_workers",
      "Remote workers",
      `${registry.nextCursor ? "At least " : ""}${plural(registry.items.length, "worker record")} ${registry.items.length === 1 && !registry.nextCursor ? "is" : "are"} visible. Connection health is not supplied by this registry.`,
      WORKERS_INSPECT_PATH,
    );
  })();

  const updateCheck: HealthCheck = !updates
    ? notSetUp(
        "updates",
        "App updates",
        "Update status is available in the installed Windows app.",
        "/settings/general#updates",
        "Desktop app only",
      )
    : updates.phase === "error"
      ? {
          id: "updates",
          title: "App updates",
          inspectPath: "/settings/general#updates",
          detail: "The last update check or operation reported an error.",
          status: { label: "Needs review", tone: "waiting" },
        }
      : updates.availableRelease
        ? {
            id: "updates",
            title: "App updates",
            inspectPath: "/settings/general#updates",
            detail: "An update is available for operator review and installation.",
            status: { label: "Update available", tone: "waiting" },
          }
        : updates.lastSuccessfulCheck
          ? {
              id: "updates",
              title: "App updates",
              inspectPath: "/settings/general#updates",
              detail: "No eligible update was reported at the last successful check.",
              status: { label: "Checked", tone: "done" },
            }
          : unknown(
              "updates",
              "App updates",
              "The installed app has not reported a successful update check.",
              "/settings/general#updates",
            );

  // A deferred check runs on System › Health; it is left out here, never counted as missing proof.
  return [...base, models, defaultModel, channels, integrations, updateCheck, workers].filter(
    (check) => check !== null,
  );
}

/** Deferred sources are explicitly inspected on System › Health. */
export function hasDeferredHealthChecks(sources: SystemHealthSources): boolean {
  return Object.values(sources).some((source) => source.state === "deferred");
}
