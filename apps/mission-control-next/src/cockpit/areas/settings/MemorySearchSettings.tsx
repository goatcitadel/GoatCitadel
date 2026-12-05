import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MemoryEmbeddingsProvider, MemoryEmbeddingsStatus } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  fetchMemoryEmbeddingsStatus,
  startMemoryEmbeddingModelDownload,
} from "@goatcitadel/mission-control-shared/api/memory-embeddings";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { StatusBadge } from "../../ui/StatusBadge";
import {
  GovernedSettingChangeStatus,
  GovernedSettingDraftState,
  GovernedSettingLoadState,
} from "./GovernedSettingParts";
import {
  MemorySearchChecksumFailure,
  MemorySearchLocalModel,
  MemorySearchServerFailure,
} from "./MemorySearchLocalModel";
import { MemorySearchRemoteFields } from "./MemorySearchRemoteFields";
import { MemorySearchTechnicalDetails } from "./MemorySearchTechnicalDetails";
import { SettingsApprovalDialog } from "./SettingsApprovalDialog";
import { useGovernedSettingsQuery } from "./governed-settings-query";
import { useGovernedRuntimeSetting } from "./use-governed-runtime-setting";
import { useOutboundAllowlistStep } from "./use-outbound-allowlist-step";
import { isBaseUrlAllowlisted } from "./web-search-state";
import {
  decodeMemorySearchDraft,
  describeMemorySearchDraft,
  draftForChoice,
  encodeMemorySearchDraft,
  findDownload,
  hostOfAddress,
  matchesMemorySearchPlan,
  MEMORY_EMBEDDINGS_OPERATION,
  MEMORY_EMBEDDINGS_STATUS_KEY,
  MEMORY_SEARCH_ANCHOR,
  MEMORY_SEARCH_CHOICES,
  memorySearchConfig,
  memorySearchPhase,
  normalizeMemorySearchDraft,
  readMemorySearchDraft,
  REMOTE_OPT_IN_LABEL,
  remoteDraftProblem,
  savedLocalModel,
  SMALLER_DOWNLOAD,
  DEFAULT_DOWNLOAD,
  wordMatchReason,
  type MemorySearchDraft,
} from "./memory-search-state";

const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 30_000;

function statusIsMoving(status: MemoryEmbeddingsStatus | undefined): boolean {
  const download = status?.server?.download?.status;
  return (
    download === "queued" ||
    download === "running" ||
    status?.server?.state === "starting" ||
    status?.reindex.state === "running"
  );
}

/** Why Review change is unavailable, as the line under it says. */
function reviewHelp(draft: MemorySearchDraft, dirty: boolean, gapHost: string | undefined): string | undefined {
  if (!dirty) return "Choose a different option to review a change.";
  if (draft.provider !== "remote") return undefined;
  if (draft.remoteOptIn !== true) return `Tick "${REMOTE_OPT_IN_LABEL}" to review this change.`;
  const problems = remoteDraftProblem(draft);
  if (!draft.url?.trim() || !draft.dimensions?.trim() || problems.url || problems.dimensions || problems.apiKeyEnv) {
    return "Enter the service address and dimensions to review this change.";
  }
  if (gapHost) return `Add ${gapHost} to the outbound allowlist to review this change.`;
  return undefined;
}

/**
 * Settings › Models › Memory: how saved memories are found when Chat answers. Choosing a provider is an
 * operator-only governed Settings change; the model download and re-index run on the Gateway and report here.
 */
export function MemorySearchSettings() {
  const queryClient = useQueryClient();
  const reviewHelpId = useId();
  const settings = useGovernedSettingsQuery();
  const status = useQuery({
    queryKey: MEMORY_EMBEDDINGS_STATUS_KEY,
    queryFn: fetchMemoryEmbeddingsStatus,
    refetchInterval: (query) => (statusIsMoving(query.state.data) ? ACTIVE_POLL_MS : IDLE_POLL_MS),
  });
  const governed = useGovernedRuntimeSetting<string>({
    settings,
    draftKey: "memory:system:embeddings",
    draftLabel: "Memory search",
    recovery: { path: "/settings/models", anchor: MEMORY_SEARCH_ANCHOR },
    read: readMemorySearchDraft,
    fallback: encodeMemorySearchDraft({ provider: "off" }),
    normalize: normalizeMemorySearchDraft,
    patch: (value) => ({ memory: { embeddings: memorySearchConfig(decodeMemorySearchDraft(value))! } }),
    operation: MEMORY_EMBEDDINGS_OPERATION,
    matchesPlan: matchesMemorySearchPlan,
    copy: {
      staleDraft:
        "Settings changed. Your draft started from an older version. Review the current memory search setting, then apply your draft again.",
      changedElsewhere: "Settings changed elsewhere. Your draft is preserved for review.",
      saved: "Memory search setting saved.",
    },
  });
  const { ready, draft } = governed;
  const value = decodeMemorySearchDraft(draft.value);
  const latestDraftValue = useRef(draft.value);
  useEffect(() => {
    latestDraftValue.current = draft.value;
  }, [draft.value]);
  const saved = decodeMemorySearchDraft(governed.current);
  const [remembered, setRemembered] = useState<MemorySearchDraft>();
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadError, setDownloadError] = useState<string>();
  const [rebaseAfterRevision, setRebaseAfterRevision] = useState<number>();
  // The saved memory search setting when the allowlist step started; the allowlist change never touches it.
  const savedAtAllowlistStep = useRef<string | undefined>(undefined);
  const allowlist = useOutboundAllowlistStep({
    settings,
    next: "review the memory search change",
    onAllowlistApplied: setRebaseAfterRevision,
  });

  // A saved change moves the Gateway's status; read it again rather than waiting for the next poll.
  const revision = settings.data?.revision;
  useEffect(() => {
    if (revision !== undefined) void queryClient.invalidateQueries({ queryKey: MEMORY_EMBEDDINGS_STATUS_KEY });
  }, [queryClient, revision]);
  // An applied allowlist change bumps the settings revision; carry the memory search draft onto it, but only a draft
  // that started from the revision the allowlist step read. Any other change stays a conflict to review.
  useEffect(() => {
    if (rebaseAfterRevision === undefined || revision === undefined || revision <= rebaseAfterRevision) return;
    setRebaseAfterRevision(undefined);
    // Another change to memory search that landed meanwhile stays a conflict, even if it arrived in the same refetch.
    const unchanged = JSON.stringify(governed.current) === savedAtAllowlistStep.current;
    if (unchanged && Number(draft.baseRevision) === rebaseAfterRevision) draft.rebaseToCurrent();
  }, [draft, governed, rebaseAfterRevision, revision]);

  const current = status.data;
  // The model the managed server runs can differ from the saved one (assistant.llamaCpp.embedding.modelId).
  const localModel = findDownload(current?.server?.modelId) ?? savedLocalModel(saved) ?? DEFAULT_DOWNLOAD;
  const phase = memorySearchPhase(current, localModel);
  const managedLocal = saved.provider === "local" && !saved.url && current?.source !== "environment";
  const draftUrl = value.url?.trim();
  const gapHost =
    value.provider === "remote" && draftUrl && !remoteDraftProblem(value).url && hostOfAddress(draftUrl)
      ? // The Gateway's remote embeddings check has no Firecrawl loopback exception.
        isBaseUrlAllowlisted(draftUrl, settings.data?.networkAllowlist ?? [], { firecrawlLoopback: false })
        ? undefined
        : hostOfAddress(draftUrl)
      : undefined;
  const help = reviewHelp(value, draft.isDirty, gapHost);
  const canReview = governed.canSave && !help && memorySearchConfig(value) !== undefined;

  const edit = (patch: Partial<MemorySearchDraft>) => {
    governed.clearNotice();
    draft.setValue(encodeMemorySearchDraft({ ...value, ...patch }));
  };
  const choose = (provider: MemoryEmbeddingsProvider) => {
    if (provider === value.provider) return;
    governed.clearNotice();
    if (value.provider === "remote") setRemembered(value);
    const next = provider === saved.provider ? saved : draftForChoice(provider, remembered);
    draft.setValue(encodeMemorySearchDraft(next));
  };

  async function download(modelId: string) {
    setDownloadBusy(true);
    setDownloadError(undefined);
    const startedFrom = draft.value;
    try {
      const next = await startMemoryEmbeddingModelDownload(modelId);
      queryClient.setQueryData(MEMORY_EMBEDDINGS_STATUS_KEY, next);
      // The managed server loads the model the setting names, so the smaller file needs the setting to name it too.
      // An edit made while the request was out wins: the model draft is set only on the draft the click started from.
      if (
        modelId === SMALLER_DOWNLOAD.id &&
        saved.model !== SMALLER_DOWNLOAD.id &&
        latestDraftValue.current === startedFrom
      ) {
        governed.clearNotice();
        draft.setValue(encodeMemorySearchDraft({ provider: "local", model: SMALLER_DOWNLOAD.id }));
      }
    } catch (error) {
      setDownloadError(`The download could not start. ${describeApiError(error).summary}`);
    } finally {
      setDownloadBusy(false);
    }
  }

  const reason = current ? wordMatchReason(current) : undefined;
  const reindex = current?.reindex;
  return (
    <section id={MEMORY_SEARCH_ANCHOR} aria-labelledby="memory-search-title" className="mt-4">
      <h3 id="memory-search-title" className="text-md font-semibold text-fg">
        Memory search
      </h3>
      <p className="mt-1 text-sm text-fg-secondary">
        Choose how GoatCitadel finds your saved memories when it answers you in Chat.
      </p>
      {status.isLoading ? <p className="mt-3 text-sm text-fg-muted">Checking memory search…</p> : null}
      {status.isError ? (
        <div className="mt-3 space-y-2">
          <p role="alert" className="text-sm text-status-failed">
            Could not read memory search status. {describeApiError(status.error).summary}
          </p>
          <Button size="sm" disabled={status.isFetching} onClick={() => void status.refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
      {current ? (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-secondary">
          <span data-memory-match-mode={current.matchMode} className="inline-flex">
            <StatusBadge
              status={
                current.matchMode === "meaning"
                  ? { tone: "done", label: "Finds memories by meaning" }
                  : { tone: "neutral", label: "Word match only" }
              }
            />
          </span>
          {reason ? <span>{reason}</span> : null}
        </p>
      ) : null}
      {reindex?.state === "running" && reindex.total > 0 ? (
        <div className="mt-3 max-w-md space-y-1 text-sm text-fg-secondary">
          <label className="block space-y-1">
            <span role="status">
              Re-indexing memories: {reindex.current} of {reindex.total}
            </span>
            <progress
              aria-label="Memory re-index"
              className="block w-full"
              value={reindex.current}
              max={reindex.total}
            />
          </label>
          <p>Memories not re-indexed yet are still found by word match until this finishes.</p>
        </div>
      ) : null}
      {reindex?.state === "failed" ? (
        <div className="mt-3">
          <Callout tone="warning" announce={false}>
            <p>
              Re-indexing stopped after {reindex.current} of {reindex.total} memories. Memories not re-indexed yet are
              still found by word match. It starts again the next time GoatCitadel starts or memory search changes.
            </p>
          </Callout>
        </div>
      ) : null}
      {managedLocal && phase.kind === "checksum_failed" ? (
        <MemorySearchChecksumFailure
          model={localModel}
          busy={downloadBusy}
          disabled={governed.locked}
          onDownload={(modelId) => void download(modelId)}
        />
      ) : null}
      {managedLocal && phase.kind === "failed" ? (
        <MemorySearchServerFailure
          cause={phase.cause}
          model={localModel}
          busy={downloadBusy}
          disabled={governed.locked}
          checking={status.isFetching}
          onDownload={(modelId) => void download(modelId)}
          onCheckAgain={() => void status.refetch()}
        />
      ) : null}
      <GovernedSettingLoadState
        governed={governed}
        loading="Loading the memory search setting…"
        incomplete="GoatCitadel did not report a memory search setting. Update GoatCitadel before changing it."
      />
      {ready ? (
        <>
          <fieldset className="mt-4" disabled={governed.locked}>
            <legend className="text-sm font-medium text-fg">How to search memories</legend>
            <ul className="mt-2 space-y-3">
              {MEMORY_SEARCH_CHOICES.map((choice) => (
                <li key={choice.provider}>
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="radio"
                      name="memory-search-provider"
                      className="mt-1"
                      checked={value.provider === choice.provider}
                      onChange={() => choose(choice.provider)}
                    />
                    <span>
                      <span className="block font-medium text-fg">{choice.label}</span>
                      <span className="block text-fg-secondary">{choice.hint}</span>
                    </span>
                  </label>
                  {choice.provider === "local" && value.provider === "local" && managedLocal ? (
                    <MemorySearchLocalModel
                      phase={phase}
                      model={localModel}
                      busy={downloadBusy}
                      disabled={governed.locked}
                      awaitsApproval={Boolean(value.model) && value.model !== saved.model}
                      onDownload={(modelId) => void download(modelId)}
                    />
                  ) : null}
                  {choice.provider === "remote" && value.provider === "remote" ? (
                    <MemorySearchRemoteFields
                      draft={value}
                      locked={governed.locked}
                      gapHost={gapHost}
                      allowlistBusy={allowlist.busy}
                      allowlistDisabled={Boolean(allowlist.approval) || governed.locked}
                      onEdit={edit}
                      onAddHost={() => {
                        if (!gapHost) return;
                        savedAtAllowlistStep.current = JSON.stringify(governed.current);
                        void allowlist.add(gapHost);
                      }}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          </fieldset>
          {downloadError ? (
            <p role="alert" className="mt-3 text-sm text-status-failed">
              {downloadError}
            </p>
          ) : null}
          {allowlist.message ? (
            <div className="mt-3">
              <Callout tone={allowlist.message.tone}>{allowlist.message.text}</Callout>
            </div>
          ) : null}
          {allowlist.approval ? (
            <SettingsApprovalDialog
              approvalId={allowlist.approval.approvalId}
              installationSetting
              onResolved={(decision) => allowlist.settle(decision)}
            />
          ) : null}
          <GovernedSettingDraftState
            governed={governed}
            unsaved={`Unsaved draft: ${describeMemorySearchDraft(value)}`}
            currentLabel={describeMemorySearchDraft(saved)}
          />
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button
              variant="primary"
              disabled={!canReview}
              aria-describedby={help ? reviewHelpId : undefined}
              onClick={() => void governed.save()}
            >
              {governed.busy ? "Reviewing…" : "Review change"}
            </Button>
            {help ? (
              <p id={reviewHelpId} className="text-sm text-fg-secondary">
                {help}
              </p>
            ) : null}
          </div>
        </>
      ) : null}
      <GovernedSettingChangeStatus
        governed={governed}
        owner="memory-search"
        recoveryLabel="Inspect memory search setting activity"
      />
      {current && ready ? (
        <MemorySearchTechnicalDetails
          status={current}
          saved={saved}
          draft={value}
          dirty={draft.isDirty}
          phase={phase}
        />
      ) : null}
    </section>
  );
}
