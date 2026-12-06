import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ChatProviderFallbackPreference } from "@goatcitadel/contracts";
import type { MissionThreadedContextDockProps } from "@goatcitadel/threaded-surface-core";
import { ContextDisclosure } from "../../../features/threaded-surface/ThreadedContextDisclosure";

type Dock = MissionThreadedContextDockProps;
type Backup = ChatProviderFallbackPreference;
type BackupRow = Backup & { id: number };

const MAX_BACKUPS = 3;
const EMPTY_BACKUP: Backup = { providerId: "", model: "", allowLocalToCloud: false };

function targetKey({ providerId, model }: Pick<Backup, "providerId" | "model">) {
  return JSON.stringify([providerId, model]);
}

function sameBackups(left: Backup[], right: Backup[]) {
  return (
    left.length === right.length &&
    left.every((backup, index) => {
      const other = right[index];
      return (
        backup.providerId === other?.providerId &&
        backup.model === other.model &&
        backup.allowLocalToCloud === other.allowLocalToCloud
      );
    })
  );
}

export function ChatBackupModelsSettings({
  dock,
  switchOn,
  disabled,
  featureOffLink,
}: {
  dock: Dock;
  switchOn?: boolean;
  disabled: boolean;
  featureOffLink: ReactNode;
}) {
  const singular = dock.prefs?.providerFallback;
  const saved = dock.prefs?.providerFallbacks ?? (singular ? [singular] : []);
  const preflight = dock.routePreflight;
  const legacyTarget = preflight?.providerFallback;
  const targets = preflight?.fallbackTargets ?? (legacyTarget ? [legacyTarget] : []);
  const routing = dock.selectedTurn?.trace.routing;
  const providerLabel = (id: string) =>
    dock.providerOptions?.find((provider) => provider.providerId === id)?.label ?? id;
  let status: ReactNode = saved.length
    ? "Your saved backups are unavailable with the current route or settings."
    : "No backups configured.";
  if (!dock.providerFallbackAvailable) {
    status =
      switchOn === true ? (
        "Provider fallback needs resumable runs, which are turned off on this installation. You can save backups for later."
      ) : switchOn === false ? (
        <>Provider fallback is turned off on this installation. You can save backups for later. {featureOffLink}</>
      ) : (
        "Provider fallback is not enabled for this runtime. You can save backups for later."
      );
  } else if (preflight?.fallbackPolicy === "armed" && targets.length > 0) {
    status = `Available in order: ${targets.map(({ providerId, model }) => `${providerLabel(providerId)} / ${model}`).join(", ")}`;
  }

  return (
    <ContextDisclosure summary="Provider fallback">
      <p role="status">{status}</p>
      <p>
        Choose up to three backup models. Chat tries them in order if the initial response fails before any tool runs.
      </p>
      <BackupEditor
        key={JSON.stringify([dock.selectedSessionId, saved])}
        dock={dock}
        saved={saved}
        disabled={disabled}
      />
      {routing?.fallbackUsed ? (
        <p role="status">
          Selected turn switched from {routing.primaryProviderId ?? "unknown provider"} /{" "}
          {routing.primaryModel ?? "unknown model"} to{" "}
          {routing.effectiveProviderId ?? routing.fallbackProviderId ?? "unknown provider"} /{" "}
          {routing.effectiveModel ?? routing.fallbackModel ?? "unknown model"}.
        </p>
      ) : null}
    </ContextDisclosure>
  );
}

function BackupEditor({ dock, saved, disabled: controlsDisabled }: { dock: Dock; saved: Backup[]; disabled: boolean }) {
  const nextId = useRef(saved.length);
  const [rows, setRows] = useState<BackupRow[]>(() => saved.map((backup, id) => ({ ...backup, id })));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const busy = saving || controlsDisabled || !dock.prefs;
  const backups = rows.map(({ providerId, model, allowLocalToCloud }) => ({
    providerId,
    model: model.trim(),
    allowLocalToCloud,
  }));
  const keys = backups.map(targetKey);
  const savedKeys = new Set(saved.map(targetKey));
  const availableProviders = new Set(
    dock.providerOptions?.filter((option) => !option.disabled).map((option) => option.providerId),
  );
  const primaryProvider = dock.routePreflight?.effectiveProviderId ?? dock.selectedProviderId ?? dock.prefs?.providerId;
  const primaryModel = dock.routePreflight?.effectiveModel ?? dock.selectedModel ?? dock.prefs?.model;
  const incomplete = backups.some((backup) => !backup.providerId || !backup.model);
  const unavailable = backups.some(
    (backup) => backup.providerId && !availableProviders.has(backup.providerId) && !savedKeys.has(targetKey(backup)),
  );
  const repeated = !incomplete && new Set(keys).size < keys.length;
  const matchesPrimary = Boolean(
    primaryProvider &&
    primaryModel &&
    backups.some(
      (backup) =>
        backup.providerId === primaryProvider &&
        (backup.model === primaryModel || backup.model === primaryModel.replace(`${primaryProvider}/`, "")) &&
        !savedKeys.has(targetKey(backup)),
    ),
  );
  const disabled = busy || incomplete || unavailable || repeated || matchesPrimary || sameBackups(backups, saved);

  function updateRows(update: (current: BackupRow[]) => BackupRow[]) {
    setSaveError(false);
    setRows(update);
  }

  function move(index: number, by: -1 | 1) {
    updateRows((current) => {
      const row = current[index];
      const neighbor = current[index + by];
      if (!row || !neighbor) return current;
      const next = [...current];
      next[index] = neighbor;
      next[index + by] = row;
      return next;
    });
  }

  async function save() {
    if (disabled) return;
    setSaving(true);
    setSaveError(false);
    try {
      await dock.onPrefPatch({ providerFallbacks: backups });
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {rows.length > 0 ? (
        <ol className="cockpit-chat-backup-list">
          {rows.map((row, index) => (
            <BackupFields
              key={row.id}
              row={row}
              position={index + 1}
              dock={dock}
              busy={busy}
              first={index === 0}
              last={index === rows.length - 1}
              onChange={(backup) =>
                updateRows((current) => current.map((item) => (item.id === row.id ? { ...backup, id: row.id } : item)))
              }
              onMove={(by) => move(index, by)}
              onRemove={() => updateRows((current) => current.filter((item) => item.id !== row.id))}
            />
          ))}
        </ol>
      ) : null}
      {repeated ? <p role="alert">Choose a different provider or model for each backup.</p> : null}
      {matchesPrimary ? <p role="alert">Choose a backup model different from the primary route.</p> : null}
      {unavailable ? <p role="alert">Choose an available provider or remove that backup.</p> : null}
      <div className="cockpit-chat-backup-actions">
        <button
          type="button"
          className="mc-next-panel-button"
          disabled={busy || rows.length >= MAX_BACKUPS}
          onClick={() => {
            const id = nextId.current++;
            updateRows((current) => [...current, { ...EMPTY_BACKUP, id }]);
          }}
        >
          Add backup
        </button>
        <button type="button" className="mc-next-panel-button" disabled={disabled} onClick={() => void save()}>
          {saving ? "Saving backups…" : "Save backups"}
        </button>
      </div>
      {saveError ? <p role="alert">Could not save the backups. Check the conversation and try again.</p> : null}
    </>
  );
}

function BackupFields({
  row,
  position,
  dock,
  busy,
  first,
  last,
  onChange,
  onMove,
  onRemove,
}: {
  row: BackupRow;
  position: number;
  dock: Dock;
  busy: boolean;
  first: boolean;
  last: boolean;
  onChange: (backup: Backup) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { loadModelsForProvider, providerOptions = [] } = dock;
  const { providerId } = row;
  const provider = providerOptions.find((option) => option.providerId === providerId);
  const modelListId = useId();
  const [loaded, setLoaded] = useState<{ providerId: string; models: string[] }>();
  useEffect(() => {
    if (!providerId || !loadModelsForProvider) return;
    let current = true;
    void loadModelsForProvider(providerId)
      .then((models) => {
        if (current) setLoaded({ providerId, models });
      })
      .catch(() => {
        if (current) setLoaded(undefined);
      });
    return () => {
      current = false;
    };
  }, [loadModelsForProvider, providerId]);
  const models = new Set([...(provider?.models ?? []), ...(loaded?.providerId === providerId ? loaded.models : [])]);
  const label = `Backup ${position}`;

  return (
    <li className="cockpit-chat-backup-row">
      <div className="cockpit-chat-backup-actions">
        <strong>{label}</strong>
        <button
          type="button"
          className="mc-next-panel-button"
          aria-label={`Move backup ${position} up`}
          disabled={busy || first}
          onClick={() => onMove(-1)}
        >
          Move up
        </button>
        <button
          type="button"
          className="mc-next-panel-button"
          aria-label={`Move backup ${position} down`}
          disabled={busy || last}
          onClick={() => onMove(1)}
        >
          Move down
        </button>
        <button
          type="button"
          className="mc-next-panel-button"
          aria-label={`Remove backup ${position}`}
          disabled={busy}
          onClick={onRemove}
        >
          Remove
        </button>
      </div>
      <div className="cockpit-chat-backup-fields">
        <label className="mc-next-context-field">
          <span>Provider</span>
          <select
            aria-label={`${label} provider`}
            value={providerId}
            disabled={busy}
            onChange={(event) => {
              const next = providerOptions.find((option) => option.providerId === event.target.value);
              onChange({ providerId: event.target.value, model: next?.defaultModel ?? "", allowLocalToCloud: false });
            }}
          >
            <option value="">Choose provider</option>
            {providerId && !provider ? (
              <option value={providerId} disabled>
                {providerId} (unavailable)
              </option>
            ) : null}
            {providerOptions.map((option) => (
              <option key={option.providerId} value={option.providerId} disabled={option.disabled}>
                {option.label}
                {option.disabled ? " (unavailable)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="mc-next-context-field">
          <span>Model</span>
          <input
            aria-label={`${label} model`}
            list={modelListId}
            value={row.model}
            disabled={busy || !providerId}
            maxLength={200}
            placeholder="Exact model ID"
            onChange={(event) => onChange({ ...row, model: event.target.value })}
          />
          <datalist id={modelListId}>
            {[...models].map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </label>
      </div>
      {providerId && !provider?.isLocalRuntime ? (
        <label className="mc-next-context-field">
          <span>
            <input
              type="checkbox"
              aria-label={`Allow local-to-hosted fallback for backup ${position}`}
              checked={row.allowLocalToCloud}
              disabled={busy}
              onChange={(event) => onChange({ ...row, allowLocalToCloud: event.target.checked })}
            />
            Allow local-to-hosted fallback
          </span>
          <small>
            Lets this hosted provider receive the conversation and included context when the primary route is local.
          </small>
        </label>
      ) : null}
    </li>
  );
}
