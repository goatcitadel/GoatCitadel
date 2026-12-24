import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  /** The choice was switched on in this visit. */
  start: boolean;
  onOpen: (href: string) => void;
}) {
  const client = useQueryClient();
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
    onSuccess: async (next) => {
      // A read that began before the download would answer with the state before it.
      await client.cancelQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY });
      client.setQueryData(MEMORY_EMBEDDINGS_STATUS_KEY, next);
    },
    // Only the answer may have been lost: the status says whether the download is running.
    onError: () => client.invalidateQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY }),
  });
  const { mutate } = download;
  const started = useRef(false);
  useEffect(() => {
    if (!active || !start || started.current) return;
    started.current = true;
    mutate();
  }, [active, start, mutate]);
  if (!active) return null;

  if (download.isPending)
    return <p className="text-sm text-fg-secondary">Starting the memory search model download…</p>;
  const phase = memorySearchPhase(status.data, DEFAULT_DOWNLOAD);
  const startFailed = download.isError && phase.kind !== "downloading" && status.data?.matchMode !== "meaning";
  const problem = startFailed
    ? `The memory search model download did not start. ${describeApiError(download.error).summary}`
    : phase.kind === "checksum_failed"
      ? "The downloaded model didn't match its expected checksum, so GoatCitadel did not use it."
      : phase.kind === "failed"
        ? serverFailureSentence(phase.cause)
        : undefined;
  // A stopped model server isn't mended by downloading its model again, so that retry only looks again.
  const checksAgain = !startFailed && phase.kind === "failed" && !failureRetriesDownload(phase.cause);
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
            onClick={() => (checksAgain ? void status.refetch() : mutate())}
          >
            Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onOpen("/settings/memory")}>
            Open Settings › Memory
          </Button>
        </div>
      </Callout>
    );
  switch (phase.kind) {
    case "downloading":
      return (
        <label className="block space-y-1 text-sm text-fg-secondary">
          <span>
            Downloading the model: {formatMegabytes(phase.bytes)} of {formatMegabytes(phase.total)}. You can carry on
            with setup; it starts by itself when the download is checked.
          </span>
          <progress
            aria-label="Memory search model download"
            className="block w-full max-w-md"
            value={phase.bytes}
            max={phase.total || 1}
          />
        </label>
      );
    case "model_missing":
      return (
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-secondary">
          <span>Finding memories by meaning needs its model. {WORDS_UNTIL_THEN}</span>
          <Button size="sm" onClick={() => mutate()}>
            Download model ({formatMegabytes(DEFAULT_DOWNLOAD.sizeBytes)})
          </Button>
        </div>
      );
    default:
      return start && status.data?.matchMode === "meaning" ? (
        <p className="text-sm text-fg-secondary">Model downloaded. GoatCitadel now finds memories by meaning.</p>
      ) : null;
  }
}
