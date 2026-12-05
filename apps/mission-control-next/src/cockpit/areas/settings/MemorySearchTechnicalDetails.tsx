import type { MemoryEmbeddingsStatus } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import {
  DEFAULT_DOWNLOAD,
  findDownload,
  hostOfAddress,
  MEMORY_EMBEDDINGS_OPERATION,
  memoryEmbeddingProfileId,
  SMALLER_DOWNLOAD,
  type MemorySearchDraft,
  type MemorySearchPhase,
} from "./memory-search-state";

type Row = readonly [label: string, value: string];

function inUse(status: MemoryEmbeddingsStatus): string {
  const parts = [status.effectiveProvider === "pseudo" ? "pseudo (word match)" : status.effectiveProvider];
  if (status.reason) parts.push(`reason: ${status.reason}`);
  if (status.server) parts.push(`server: ${status.server.state}`);
  return parts.join(" · ");
}

/**
 * Model rows for the saved setting (read from the live status) or for a draft (read from the draft alone, so an
 * active model's id, dimensions and profile are never shown beside a different draft).
 */
function modelRows(
  saved: MemorySearchDraft,
  status: MemoryEmbeddingsStatus,
  phase: MemorySearchPhase,
  runningModel: string | undefined,
  fromDraft: boolean,
): Row[] {
  const live = fromDraft ? undefined : status;
  if (saved.provider === "off" && (fromDraft || status.effectiveProvider === "pseudo")) {
    return [
      ["Model id", "none"],
      ["Dimensions", "none"],
      ["Profile id", "none"],
      ["Default local model", `${DEFAULT_DOWNLOAD.id} · ${DEFAULT_DOWNLOAD.dimensions} dimensions`],
    ];
  }
  const modelId =
    live?.modelId ?? runningModel ?? saved.model ?? (saved.provider === "local" ? DEFAULT_DOWNLOAD.id : undefined);
  const catalog = saved.provider === "local" && !saved.url ? findDownload(modelId) : undefined;
  const dimensions =
    live?.dimensions ?? catalog?.dimensions ?? (saved.dimensions ? Number(saved.dimensions) : undefined);
  const provider =
    live && live.effectiveProvider !== "pseudo"
      ? live.effectiveProvider
      : saved.provider === "local"
        ? "llamacpp"
        : "remote";
  const active = live?.matchMode === "meaning";
  const profile =
    live?.reindex.targetProfileId ??
    (modelId && dimensions ? memoryEmbeddingProfileId(provider, modelId, dimensions) : undefined);
  const rows: Row[] = [
    [
      "Model id",
      modelId ? `${modelId}${catalog ? ` (${catalog.file})` : saved.provider === "remote" ? " (remote)" : ""}` : "none",
    ],
    ["Dimensions", dimensions ? String(dimensions) : "none"],
    [
      "Profile id",
      profile
        ? `${profile}${active ? "" : live && phase.kind === "checksum_failed" ? " (not active)" : catalog ? " (after download)" : " (after save)"}`
        : "none",
    ],
  ];
  if (live && catalog && phase.kind === "checksum_failed") {
    rows.push(["Expected sha256", catalog.sha256], ["Check result", "sha_mismatch"]);
  } else if (live && phase.kind === "failed") {
    rows.push(["Server failure", phase.cause ?? "unknown"]);
  } else if (catalog && !active && catalog.id !== SMALLER_DOWNLOAD.id) {
    rows.push([
      "Smaller download",
      `${SMALLER_DOWNLOAD.id} · ${SMALLER_DOWNLOAD.dimensions} dimensions · ${SMALLER_DOWNLOAD.sizeBytes.toLocaleString("en-US")} bytes`,
    ]);
  }
  return rows;
}

function describeDraft(draft: MemorySearchDraft): string {
  const parts = [`provider: ${draft.provider}`];
  if (draft.url) parts.push(`url: ${draft.url}`);
  if (draft.model) parts.push(`model: ${draft.model}`);
  if (draft.dimensions) parts.push(`dimensions: ${draft.dimensions}`);
  if (draft.provider === "remote") parts.push(`remoteOptIn: ${draft.remoteOptIn === true}`);
  if (draft.apiKeyEnv) parts.push(`apiKeyEnv: ${draft.apiKeyEnv}`);
  return parts.join(" · ");
}

/** Secondary diagnostics: the real catalog model, profile, setting source and re-index counts. */
export function MemorySearchTechnicalDetails({
  status,
  saved,
  draft,
  dirty,
  phase,
}: {
  status: MemoryEmbeddingsStatus;
  saved: MemorySearchDraft;
  draft: MemorySearchDraft;
  dirty: boolean;
  phase: MemorySearchPhase;
}) {
  const settingRow: Row = [
    dirty ? "Saved setting" : "Setting",
    `provider: ${status.configuredProvider} · source: ${status.source}`,
  ];
  const rows: Row[] = [settingRow];
  if (dirty) rows.push(["Draft", describeDraft(draft)]);
  // The managed server's model describes the saved setting only; a draft names its own.
  const runningModel = dirty ? undefined : status.server?.modelId;
  rows.push(["In use", inUse(status)], ...modelRows(dirty ? draft : saved, status, phase, runningModel, dirty));
  if (status.reindex.state !== "idle" || status.reindex.total > 0) {
    const { state, current, stale, total, lastError } = status.reindex;
    rows.push([
      "Re-index",
      `${state} · current ${current} · stale ${stale} · total ${total}${lastError ? ` · ${lastError}` : ""}`,
    ]);
  }
  if (phase.kind === "downloading") {
    rows.push([
      "Download",
      `${phase.bytes.toLocaleString("en-US")} of ${plural(phase.total, "byte")} · job ${phase.jobId}`,
    ]);
  }
  if (dirty) {
    const host = draft.provider === "remote" ? hostOfAddress(draft.url) : undefined;
    rows.push(["Change Plan", `${MEMORY_EMBEDDINGS_OPERATION}${host ? " · allowlist step: network_allowlist" : ""}`]);
  }
  return (
    <div className="mt-4">
      <TechnicalDetails>
        <dl className="cockpit-definition-grid grid gap-x-4 gap-y-1">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="font-medium text-fg">{label}</dt>
              <dd className="min-w-0 break-all font-mono text-xs leading-5">{value}</dd>
            </div>
          ))}
        </dl>
      </TechnicalDetails>
    </div>
  );
}
