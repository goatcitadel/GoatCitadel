import { useRef } from "react";
import { Download, RotateCw } from "lucide-react";
import type { MemoryEmbeddingModelDownloadSummary, MemoryEmbeddingsServerFailure } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import {
  failureRetriesDownload,
  formatMegabytes,
  serverFailureSentence,
  SMALLER_DOWNLOAD,
  type MemorySearchPhase,
} from "./memory-search-state";

const SMALLER_HELP =
  "The smaller download suits computers with less memory. It finds slightly fewer matches. Each file is checked before it is used.";

/** Under "On this computer": the model download, its progress, or nothing once the model is in place. */
export function MemorySearchLocalModel({
  phase,
  model,
  busy,
  disabled,
  awaitsApproval = false,
  onDownload,
}: {
  phase: MemorySearchPhase;
  model: MemoryEmbeddingModelDownloadSummary;
  busy: boolean;
  disabled: boolean;
  /** The draft names a different model than the saved setting, so its change still needs review. */
  awaitsApproval?: boolean;
  onDownload: (modelId: string) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  // The pressed button is disabled and then replaced, so keyboard focus moves to the area that shows the progress.
  const download = (modelId: string) => {
    area.current?.focus();
    onDownload(modelId);
  };
  if (phase.kind === "downloading") {
    return (
      <div ref={area} tabIndex={-1} className="mt-2 space-y-2 pl-6">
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
          {awaitsApproval
            ? "You can leave this page. Search by meaning with this model starts after the file is downloaded and checked and you review and approve the change below."
            : "You can leave this page. Search by meaning starts on its own once the file is downloaded and checked."}
        </p>
      </div>
    );
  }
  if (phase.kind !== "model_missing") return null;
  const showSmaller = model.id !== SMALLER_DOWNLOAD.id;
  return (
    <div ref={area} tabIndex={-1} className="mt-2 space-y-2 pl-6">
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={disabled || busy} onClick={() => download(model.id)}>
          <Download aria-hidden="true" className="size-4" />
          {busy ? "Starting the download…" : `Download model (${formatMegabytes(model.sizeBytes)})`}
        </Button>
        {showSmaller ? (
          <Button disabled={disabled || busy} onClick={() => download(SMALLER_DOWNLOAD.id)}>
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

/** Any other reason the managed model cannot be used: say what the Gateway knows, and offer the matching retry. */
export function MemorySearchServerFailure({
  cause,
  model,
  busy,
  disabled,
  checking,
  onDownload,
  onCheckAgain,
}: {
  cause: MemoryEmbeddingsServerFailure | undefined;
  model: MemoryEmbeddingModelDownloadSummary;
  busy: boolean;
  disabled: boolean;
  checking: boolean;
  onDownload: (modelId: string) => void;
  onCheckAgain: () => void;
}) {
  return (
    <div className="mt-3">
      <Callout tone="error">
        <p>{serverFailureSentence(cause)} Memory search stays on word match.</p>
        <div className="mt-2">
          {failureRetriesDownload(cause) ? (
            <Button size="sm" disabled={disabled || busy} onClick={() => onDownload(model.id)}>
              <RotateCw aria-hidden="true" className="size-4" />
              Try the download again
            </Button>
          ) : (
            <Button size="sm" disabled={checking} onClick={onCheckAgain}>
              <RotateCw aria-hidden="true" className="size-4" />
              Check again
            </Button>
          )}
        </div>
      </Callout>
    </div>
  );
}
