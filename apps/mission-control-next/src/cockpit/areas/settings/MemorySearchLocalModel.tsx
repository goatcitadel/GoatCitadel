import { Download, RotateCw } from "lucide-react";
import type { MemoryEmbeddingModelDownloadSummary } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { formatMegabytes, SMALLER_DOWNLOAD, type MemorySearchPhase } from "./memory-search-state";

const SMALLER_HELP =
  "The smaller download suits computers with less memory. It finds slightly fewer matches. Each file is checked before it is used.";

/** Under "On this computer": the model download, its progress, or nothing once the model is in place. */
export function MemorySearchLocalModel({
  phase,
  model,
  busy,
  disabled,
  onDownload,
}: {
  phase: MemorySearchPhase;
  model: MemoryEmbeddingModelDownloadSummary;
  busy: boolean;
  disabled: boolean;
  onDownload: (modelId: string) => void;
}) {
  if (phase.kind === "downloading") {
    return (
      <div className="mt-2 space-y-2 pl-6">
        <label className="block space-y-1 text-sm text-fg-secondary">
          <span>
            Downloading the model: {formatMegabytes(phase.bytes)} of {formatMegabytes(phase.total)} ({phase.percent}%)
          </span>
          <progress
            aria-label="Memory search model download"
            className="block w-full max-w-md"
            value={phase.bytes}
            max={phase.total || 1}
          />
        </label>
        <Button variant="primary" disabled aria-busy="true">
          Downloading…
        </Button>
        <p className="text-sm text-fg-secondary">
          You can leave this page. Search by meaning starts on its own once the file is downloaded and checked.
        </p>
      </div>
    );
  }
  if (phase.kind !== "model_missing" && phase.kind !== "download_failed") return null;
  const showSmaller = model.id !== SMALLER_DOWNLOAD.id;
  return (
    <div className="mt-2 space-y-2 pl-6">
      {phase.kind === "download_failed" ? (
        <Callout tone="error" announce={false}>
          <p>The model download did not finish. Try the download again.</p>
        </Callout>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={disabled || busy} onClick={() => onDownload(model.id)}>
          <Download aria-hidden="true" className="size-4" />
          {busy ? "Starting the download…" : `Download model (${formatMegabytes(model.sizeBytes)})`}
        </Button>
        {showSmaller ? (
          <Button disabled={disabled || busy} onClick={() => onDownload(SMALLER_DOWNLOAD.id)}>
            Smaller download ({formatMegabytes(SMALLER_DOWNLOAD.sizeBytes)})
          </Button>
        ) : null}
      </div>
      {showSmaller ? <p className="text-sm text-fg-secondary">{SMALLER_HELP}</p> : null}
    </div>
  );
}

/** The model file failed its pinned sha256: nothing was loaded, and the operator can download it again. */
export function MemorySearchChecksumFailure({
  model,
  busy,
  disabled,
  onDownload,
}: {
  model: MemoryEmbeddingModelDownloadSummary;
  busy: boolean;
  disabled: boolean;
  onDownload: (modelId: string) => void;
}) {
  return (
    <div className="mt-3">
      <Callout tone="error">
        <p>
          The downloaded model didn&apos;t match its expected checksum, so GoatCitadel did not use it. Try the download
          again. If it fails again, the download source may have changed; leave memory search on word match and check
          for a GoatCitadel update.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" disabled={disabled || busy} onClick={() => onDownload(model.id)}>
            <RotateCw aria-hidden="true" className="size-4" />
            Try the download again
          </Button>
          {model.id !== SMALLER_DOWNLOAD.id ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || busy}
              onClick={() => onDownload(SMALLER_DOWNLOAD.id)}
            >
              Smaller download ({formatMegabytes(SMALLER_DOWNLOAD.sizeBytes)})
            </Button>
          ) : null}
        </div>
      </Callout>
    </div>
  );
}
