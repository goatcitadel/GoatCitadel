import { useId, useState } from "react";
import {
  useCitadelVaultEditor,
  VAULT_UNAVAILABLE_MESSAGE,
} from "../../../features/native-routes/library/use-citadel-vault-editor";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { Sheet } from "../../ui/Sheet";
import { Dialog } from "../../ui/Dialog";
import { UnsavedChangesDialog } from "../../ui/UnsavedChangesDialog";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { CITADEL_PAGE_LABELS } from "../../../app/route-model";
import { TimeText } from "../../ui/TimeText";
import { RevealedSecret, SecretValueInput } from "./CitadelVaultSecretControls";

const inputClass =
  "mt-1 block min-h-10 w-full rounded-md border border-line-control bg-canvas px-3 py-2 text-sm text-fg";
export function CitadelVaultSettings({ citadelId }: { citadelId: string }) {
  const editor = useCitadelVaultEditor(citadelId),
    { vault, selectedSecret } = editor;
  const id = useId(),
    [search, setSearch] = useState(""),
    [limit, setLimit] = useState(50);
  const filtered = editor.items.filter((item) => item.secretName.toLowerCase().includes(search.toLowerCase()));
  const unavailableNotice = vault.cryptoUnavailable ? (
    <Callout tone="warning" announce={false}>
      {VAULT_UNAVAILABLE_MESSAGE}
    </Callout>
  ) : null;
  const errorNotice = vault.error ? (
    <p role="alert" className="text-sm text-status-failed">
      {vault.error}
    </p>
  ) : null;
  const currentReview = editor.reviewRequired ? (
    <section aria-label="Current Vault review" className="space-y-2 rounded-md border border-status-waiting p-3">
      <p className="text-sm text-fg-secondary">
        The Vault changed. Review its current names and update times before retrying. Your draft is retained.
      </p>
      <p className="text-xs text-fg-muted">
        {vault.snapshot?.items.length ?? "Unavailable"} stored names ·{" "}
        {vault.snapshot?.record?.lifecycleStatus ?? "No Citadel profile"}
      </p>
      <ul className="space-y-1 text-sm text-fg-secondary">
        {vault.snapshot?.items.slice(0, 50).map((item) => (
          <li key={item.secretId} className="break-all">
            {item.secretName} · <TimeText prefix="Updated" value={item.updatedAt} />
          </li>
        ))}
      </ul>
      <Button
        size="sm"
        disabled={
          vault.loading || vault.locked || !vault.snapshot || vault.snapshot.record?.lifecycleStatus === "archived"
        }
        onClick={editor.acceptReview}
      >
        Use current Vault review
      </Button>
    </section>
  ) : null;
  return (
    <section id="citadel-vault" aria-label="Citadel Vault" className="space-y-4">
      <header className="space-y-1">
        <h3 className="text-md font-semibold text-fg">{CITADEL_PAGE_LABELS["citadel-vault"]}</h3>
        <p className="text-sm text-fg-secondary">
          Review stored secret names and update times for {vault.snapshot?.record?.name ?? "the selected Citadel"}.
        </p>
      </header>
      {unavailableNotice}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={vault.loading || editor.busy} onClick={() => void editor.refresh()}>
          Refresh Vault metadata
        </Button>
        <Button
          size="sm"
          disabled={vault.cryptoUnavailable || !vault.snapshot || vault.locked || vault.loading}
          onClick={editor.openForm}
        >
          Store secret{editor.secretDraft.isDirty ? " · Unsaved" : ""}
        </Button>
      </div>
      {vault.loading ? (
        <p role="status" className="text-sm text-fg-secondary">
          Loading Vault metadata…
        </p>
      ) : null}
      {!editor.formOpen ? errorNotice : null}
      {vault.snapshot?.record?.lifecycleStatus === "archived" ? (
        <p className="text-sm text-status-waiting">Restore this Citadel before changing its Vault.</p>
      ) : null}
      {!editor.formOpen ? currentReview : null}
      {vault.snapshot ? (
        <>
          <label htmlFor={`${id}-search`} className="block text-sm text-fg-secondary">
            Find a stored secret
            <input
              id={`${id}-search`}
              className={inputClass}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setLimit(50);
              }}
            />
          </label>
          <p className="text-xs text-fg-muted">
            Showing {Math.min(limit, filtered.length)} of {filtered.length} matching names.
          </p>
          {!filtered.length ? (
            <p className="text-sm text-fg-muted">
              {editor.items.length ? "No matching secret names." : "No secrets stored."}
            </p>
          ) : (
            <ul className="divide-y divide-line-subtle rounded-md border border-line">
              {filtered.slice(0, limit).map((item) => (
                <li key={item.secretId} className="flex flex-wrap items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <p className="break-all text-sm font-semibold text-fg">{item.secretName}</p>
                    <p className="text-xs text-fg-muted">
                      <TimeText prefix="Updated" value={item.updatedAt} />
                    </p>
                  </div>
                  <Button size="sm" onClick={() => editor.inspect(item.secretId)}>
                    Inspect {item.secretName}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {filtered.length > limit ? (
            <Button size="sm" onClick={() => setLimit((value) => value + 50)}>
              Show more secret names
            </Button>
          ) : null}
        </>
      ) : null}
      <Sheet
        sideOnDesktop
        open={editor.formOpen}
        onOpenChange={(open) => {
          if (!open) editor.closeDetails();
        }}
        title="Store a secret"
      >
        <div className="space-y-3">
          {unavailableNotice}
          {currentReview}
          {errorNotice}
          <label htmlFor={`${id}-name`} className="block text-sm text-fg-secondary">
            Secret name
            <input
              id={`${id}-name`}
              className={inputClass}
              value={editor.draft.name}
              autoComplete="off"
              maxLength={200}
              onChange={(event) => editor.setDraft((value) => ({ ...value, name: event.target.value }))}
            />
          </label>
          <SecretValueInput
            value={editor.draft.value}
            onChange={(event) => editor.setDraft((value) => ({ ...value, value: event.target.value }))}
          />
          <p className="text-xs text-fg-muted">
            Secret input stays in this app session until you seal and store it or discard it. Replacing an existing name
            requires confirmation. Provider and tool access require separate configuration.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={!editor.canStore || !editor.draft.name.trim() || !editor.draft.value}
              onClick={() => void editor.store()}
            >
              {editor.busy ? "Sealing…" : "Seal & store"}
            </Button>
            <Button onClick={editor.closeDetails}>Close secret editor</Button>
          </div>
        </div>
      </Sheet>
      <Sheet
        sideOnDesktop
        open={Boolean(selectedSecret)}
        onOpenChange={(open) => {
          if (!open) editor.closeDetails();
        }}
        title={selectedSecret?.secretName ?? "Secret"}
      >
        {selectedSecret ? (
          <div className="space-y-3">
            {unavailableNotice ?? (
              <p className="text-sm text-fg-secondary">
                Explicit reveals show the current value temporarily. It hides after 30 seconds, on refresh, or when this
                inspection closes.
              </p>
            )}
            <dl className="space-y-1 text-xs text-fg-muted">
              <dt>Created</dt>
              <dd>
                <TimeText absolute value={selectedSecret.createdAt} />
              </dd>
              <dt>Updated</dt>
              <dd>
                <TimeText absolute value={selectedSecret.updatedAt} />
              </dd>
            </dl>
            <TechnicalDetails>
              <p className="text-xs">
                Secret ID <code className="break-all font-mono">{selectedSecret.secretId}</code>
              </p>
            </TechnicalDetails>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={
                  vault.loading || (vault.cryptoUnavailable && editor.revealed[selectedSecret.secretId] === undefined)
                }
                onClick={() =>
                  editor.revealed[selectedSecret.secretId] === undefined
                    ? void editor.reveal(selectedSecret.secretId)
                    : editor.clearReveals()
                }
              >
                {editor.revealed[selectedSecret.secretId] === undefined ? "Reveal secret" : "Hide secret"}
              </Button>
              <Button variant="danger" disabled={!vault.ready || editor.reviewRequired} onClick={editor.reviewDelete}>
                Delete secret
              </Button>
            </div>
            {editor.revealed[selectedSecret.secretId] !== undefined ? (
              <RevealedSecret
                key={selectedSecret.secretId}
                value={editor.revealed[selectedSecret.secretId] ?? ""}
                onHide={editor.clearReveals}
              />
            ) : null}
            {editor.revealErrors[selectedSecret.secretId] ? (
              <p role="alert" className="text-sm text-status-failed">
                {editor.revealErrors[selectedSecret.secretId]}
              </p>
            ) : null}
          </div>
        ) : null}
      </Sheet>
      <Dialog
        open={editor.pendingStore !== null}
        title="Replace secret?"
        description={
          vault.cryptoUnavailable
            ? VAULT_UNAVAILABLE_MESSAGE
            : `Replace "${editor.pendingStore?.draft.name.trim()}" with the value you entered? The previous value cannot be recovered.`
        }
        onOpenChange={(open) => {
          if (!open && !editor.busy) editor.cancelStore();
        }}
      >
        <div className="flex flex-wrap gap-2">
          <Button
            variant="danger"
            disabled={vault.cryptoUnavailable}
            loading={editor.busy}
            onClick={() => {
              if (editor.pendingStore) void editor.save(editor.pendingStore.draft, editor.pendingStore.revision);
            }}
          >
            Replace secret
          </Button>
          <Button disabled={editor.busy} onClick={editor.cancelStore}>
            Cancel
          </Button>
        </div>
      </Dialog>
      <Dialog
        open={editor.pendingDelete !== null}
        title="Delete secret?"
        description={`Permanently remove "${editor.pendingDelete?.name}" from the selected Citadel? This cannot be undone.`}
        onOpenChange={(open) => {
          if (!open && !editor.busy) editor.cancelDelete();
        }}
      >
        <div className="flex flex-wrap gap-2">
          <Button variant="danger" loading={editor.busy} onClick={() => void editor.remove()}>
            Delete secret
          </Button>
          <Button disabled={editor.busy} onClick={editor.cancelDelete}>
            Cancel
          </Button>
        </div>
      </Dialog>
      <UnsavedChangesDialog {...editor.leave.dialogProps} />
      <p className="text-xs text-fg-muted">
        Values stay sealed at rest. Per-Chamber keys and key rotation are unavailable.
      </p>
    </section>
  );
}
