import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MemoryEmbeddingsStatus } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  fetchMemoryEmbeddingsStatus,
  startMemoryEmbeddingModelDownload,
} from "@goatcitadel/mission-control-shared/api/memory-embeddings";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import {
  DEFAULT_DOWNLOAD,
  failureRetriesDownload,
  formatMegabytes,
  MEMORY_EMBEDDINGS_STATUS_KEY,
  MEMORY_SEARCH_ACTIVE_POLL_MS,
  memorySearchIsMoving,
  memorySearchPhase,
  serverFailureSentence,
} from "./memory-search-state";

const WORDS_UNTIL_THEN = "Until then, memory search matches words.";

/**
 * The model behind "Find memories by meaning", shown under every first-run step so setup carries on while it downloads.
 * The approval named the download, so it starts once the choice is applied here; a choice applied elsewhere is offered.
 */
export function FirstRunModelDownload({
  active,
  start,
  onOpen,
}: {
  /** The saved choice is the local model. */
  active: boolean;
  /** The choice was asked for in this visit; it counts once `active` says it is saved. */
  start: boolean;
  onOpen: (href: string) => void;
}) {
  const client = useQueryClient();
  const [asked, setAsked] = useState(false);
  const status = useQuery({
    queryKey: MEMORY_EMBEDDINGS_STATUS_KEY,
    queryFn: fetchMemoryEmbeddingsStatus,
    enabled: active,
    // The features step read this before the choice was saved.
    staleTime: 0,
    refetchInterval: (query) => (memorySearchIsMoving(query.state.data) ? MEMORY_SEARCH_ACTIVE_POLL_MS : false),
  });
  const download = useMutation({
    mutationFn: () => startMemoryEmbeddingModelDownload(DEFAULT_DOWNLOAD.id),
    // The job on record before this request, so a later one can be told apart from it.
    onMutate: () => {
      setAsked(true);
      return { before: client.getQueryData<MemoryEmbeddingsStatus>(MEMORY_EMBEDDINGS_STATUS_KEY) };
    },
    onSuccess: async (next) => {
      // A read that began before the download would answer with the state before it.
      await client.cancelQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY });
      client.setQueryData(MEMORY_EMBEDDINGS_STATUS_KEY, next);
    },
    // Only the answer may have been lost: the status says whether the download is running.
    onError: () => client.invalidateQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY }),
  });
  const { mutate, reset } = download;
  const started = useRef(false);
  const area = useRef<HTMLDivElement>(null);
  // The pressed button goes away, so keyboard focus moves to the area that says what happens next.
  const startFromButton = () => {
    area.current?.focus();
    mutate();
  };
  useEffect(() => {
    if (!active || !start || started.current) return;
    started.current = true;
    mutate();
  }, [active, start, mutate]);
  const phase = memorySearchPhase(status.data, DEFAULT_DOWNLOAD);
  const jobId = status.data?.server?.download?.jobId;
  const before = download.context?.before;
  // The request arrived although its answer was lost: from here on the Gateway's own state says how it went.
  const confirmed =
    download.isError &&
    (phase.kind === "downloading" || Boolean(before && jobId && jobId !== before.server?.download?.jobId));
  useEffect(() => {
    if (confirmed) reset();
  }, [confirmed, reset]);
  if (!active) return null;

  // Setup may have moved on, so the start and the end are announced; the polled progress in between is not.
  const outcome = download.isPending
    ? "Starting the memory search model download…"
    : asked && !status.isError && status.data?.matchMode === "meaning"
      ? "Model downloaded. GoatCitadel now finds memories by meaning."
      : null;

  const startFailed = download.isError && !confirmed && status.data?.matchMode !== "meaning";
  const problem = startFailed
    ? `The memory search model download did not start. ${describeApiError(download.error).summary}`
    : phase.kind === "checksum_failed"
      ? "The downloaded model didn't match its expected checksum, so GoatCitadel did not use it."
      : phase.kind === "failed"
        ? serverFailureSentence(phase.cause)
        : undefined;
  // A stopped model server isn't mended by downloading its model again, so that retry only looks again.
  const checksAgain = !startFailed && phase.kind === "failed" && !failureRetriesDownload(phase.cause);
  const checkAgain = (
    <Button size="sm" onClick={() => void status.refetch({ cancelRefetch: false })}>
      Check again
    </Button>
  );
  const renderState = () => {
    // The error count stays while a retry runs, so the message and its button don't come and go.
    if (!problem && !status.data && status.errorUpdateCount > 0)
      return (
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
          <span>GoatCitadel couldn&apos;t check the memory search model.</span>
          {checkAgain}
        </div>
      );
    const stale =
      status.data && status.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-status-waiting">
          <span>GoatCitadel couldn&apos;t check again just now. This is the last reading.</span>
          {checkAgain}
        </div>
      ) : null;
    if (problem)
      return (
        <Callout tone="error">
          <p>
            {problem} {WORDS_UNTIL_THEN}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={checksAgain && status.isFetching}
              onClick={() => (checksAgain ? void status.refetch() : startFromButton())}
            >
              Try again
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onOpen("/settings/memory")}>
              Open Settings › Memory
            </Button>
          </div>
          {stale ? <div className="mt-2">{stale}</div> : null}
        </Callout>
      );
    switch (phase.kind) {
      case "downloading":
        return (
          <div className="space-y-2">
            <label className="block space-y-1 text-sm text-fg-secondary">
              <span>
                Downloading the model: {formatMegabytes(phase.bytes)} of {formatMegabytes(phase.total)}. You can carry
                on with setup; it starts by itself when the download is checked.
              </span>
              <progress
                aria-label="Memory search model download"
                className="block w-full max-w-md"
                value={phase.bytes}
                max={phase.total || 1}
              />
            </label>
            {stale}
          </div>
        );
      case "model_missing":
        return (
          <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
            <span>Finding memories by meaning needs its model. {WORDS_UNTIL_THEN}</span>
            <Button size="sm" onClick={startFromButton}>
              Download model ({formatMegabytes(DEFAULT_DOWNLOAD.sizeBytes)})
            </Button>
            {stale}
          </div>
        );
      default:
        return stale;
    }
  };
  const state = download.isPending ? null : renderState();
  return (
    <div ref={area} tabIndex={-1} className={outcome || state ? undefined : "sr-only"}>
      <div role="status" className="text-sm text-fg-secondary">
        {outcome}
      </div>
      {state}
    </div>
  );
}
