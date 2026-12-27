import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { IntegrationConnection } from "@goatcitadel/contracts";
import { fetchIntegrationConnections } from "@goatcitadel/mission-control-shared/api/client";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { ConfirmModal } from "@goatcitadel/mission-control-shared/components/ConfirmModal";
import {
  canToggleIntegration,
  useIntegrationEnabled,
} from "../../../features/native-routes/settings/use-integration-enabled";
import {
  checkIntegrationAttemptOutcome,
  useIntegrationConnectionMutation,
} from "../../../features/native-routes/settings/integration-connection-mutation";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { IntegrationManagementSettings, type IntegrationManagementSelection } from "./IntegrationManagementSettings";
import { useDraftLeave } from "../../../features/native-routes/library/DraftLeaveDialog";
import { McpDraftLeave } from "./McpDraftLeave";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { SAVED_CONNECTION_STATUS_LABELS } from "./settings-vocabulary";
import { consumeGoogleOAuthReturnFragment } from "../../../features/native-routes/settings/google-oauth-return";
import { Callout } from "../../ui/Callout";

const PAGE_SIZE = 20;
export function IntegrationConnectionsSettings({
  workspaceId,
  addCatalogId,
  onAddHandled,
}: {
  workspaceId: string;
  /** A catalog entry a Set up link asked to add: opens management on its add form, once. */
  addCatalogId?: string;
  /** Called once the add form has opened (or could not), so the request leaves the address. */
  onAddHandled?: () => void;
}) {
  const connections = useQuery({
    queryKey: ["settings", "integration-connections"],
    queryFn: () => fetchIntegrationConnections(),
  });
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [search, setSearch] = useState("");
  const [managementOpen, setManagementOpen] = useState(false);
  const [selection, setSelection] = useState<IntegrationManagementSelection | null>(null);
  const [googleReturn, setGoogleReturn] = useState<string>();
  useEffect(() => {
    // Google's sign-in redirect lands here in a new tab; hand it to the tab that started Connect Google.
    const result = consumeGoogleOAuthReturnFragment();
    if (result)
      setGoogleReturn(
        result.code
          ? "Google sign-in finished. The GoatCitadel tab where you chose Connect Google completes the connection, so you can close this tab. If that tab is closed, start Connect Google again."
          : `Google did not grant access (${result.error}). Nothing changed. Start Connect Google again if needed.`,
      );
  }, []);
  const manage = (connectionId: string) => {
    setManagementOpen(true);
    setSelection((current) => ({ connectionId, nonce: (current?.nonce ?? 0) + 1 }));
  };
  const leave = useDraftLeave();
  const ready = !connections.isError && Array.isArray(connections.data?.items);
  // The request is kept here until management has acted on it, so removing it from the address does not lose it.
  const [addRequest, setAddRequest] = useState<string | null>(null);
  const handledAdd = useRef<string | null>(null);
  useEffect(() => {
    if (!addCatalogId || !ready || handledAdd.current === addCatalogId) return;
    handledAdd.current = addCatalogId;
    setAddRequest(addCatalogId);
    setManagementOpen(true);
  }, [addCatalogId, ready]);
  const control = useIntegrationEnabled({
    workspaceId,
    available: ready && !connections.isFetching,
    reload: () => connections.refetch(),
  });
  const items = ready
    ? connections.data!.items.filter((item) => item.kind !== "channel" && item.kind !== "external_connector")
    : [];
  const filtered = items.filter((item) => `${item.label} ${item.key}`.toLowerCase().includes(search.toLowerCase()));
  const reviewed = control.review;
  return (
    <section
      id="integration-connections"
      aria-label="Integration connections"
      className="mt-4 space-y-3 border-t border-line-subtle pt-4"
    >
      <header>
        <h3 className="text-md font-semibold text-fg">Saved integrations</h3>
        <p className="mt-1 text-sm text-fg-secondary">
          Connections for this GoatCitadel installation, across all workspaces. Review a saved connection before
          enabling or disabling it.
        </p>
        <p className="mt-1 text-xs text-fg-muted">
          Enabled state controls runtime availability. Connection health, tool policy, and approvals still apply.
        </p>
      </header>
      {googleReturn ? <Callout announce={false}>{googleReturn}</Callout> : null}
      <Button
        aria-expanded={managementOpen}
        onClick={() => (managementOpen ? leave.request(() => setManagementOpen(false)) : setManagementOpen(true))}
      >
        {managementOpen ? "Hide connection management" : "Add and manage integrations"}
      </Button>
      {managementOpen ? (
        <IntegrationManagementSettings
          workspaceId={workspaceId}
          selection={selection}
          createRequest={addRequest ? { catalogId: addRequest } : null}
          onCreateRequestHandled={() => {
            setAddRequest(null);
            onAddHandled?.();
          }}
        />
      ) : null}
      <McpDraftLeave {...leave.dialogProps} />
      <Button
        size="sm"
        disabled={connections.isFetching || control.checking || control.attempt.pending}
        onClick={() => void connections.refetch()}
      >
        Refresh integrations
      </Button>
      {connections.isLoading ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading saved integrations…
        </p>
      ) : null}
      {connections.isError ? (
        <p role="alert" className="text-sm text-status-failed">
          Integration directory unavailable: {describeApiError(connections.error).summary}
        </p>
      ) : null}
      {!connections.isLoading && !connections.isError && !ready ? (
        <p role="alert" className="text-sm text-status-failed">
          Integrations could not load. Refresh before changing a connection.
        </p>
      ) : null}
      {control.notice ? (
        <p role="status" className="break-words text-sm text-fg-secondary">
          {control.notice}
        </p>
      ) : null}
      {control.checking ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading connections…
        </p>
      ) : null}
      {ready ? (
        <>
          <Field label="Search saved integrations">
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="search"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setLimit(PAGE_SIZE);
                }}
                className="mt-1 block min-h-10 w-full rounded-md border border-line-control bg-canvas px-3 text-md sm:text-sm text-fg"
              />
            )}
          </Field>
          <p className="text-xs text-fg-muted">
            Showing {Math.min(limit, filtered.length)} of {filtered.length} loaded integrations
            {connections.data!.items.length === 300 ? " · Showing the first 300 records" : ""}.
          </p>
          <ul className="divide-y divide-line-subtle">
            {filtered.slice(0, limit).map((connection) => (
              <IntegrationRow
                key={connection.connectionId}
                connection={connection}
                disabled={connections.isFetching || control.checking || Boolean(reviewed)}
                onReview={() => void control.requestReview(connection)}
                onManage={() => manage(connection.connectionId)}
                onSettled={() => {
                  // Close only this row's now-stale review; another row's open review is untouched.
                  if (control.review?.connection.connectionId === connection.connectionId) control.cancel();
                }}
                readback={async () => {
                  const read = await connections.refetch();
                  if (read.isError) throw read.error;
                }}
              />
            ))}
          </ul>
          {!filtered.length && !managementOpen ? (
            <p className="text-sm text-fg-muted">
              No saved integrations match this view. Use Add and manage integrations to set up a connection.
            </p>
          ) : null}
          {filtered.length > limit ? (
            <Button size="sm" onClick={() => setLimit((value) => value + PAGE_SIZE)}>
              Show more integrations
            </Button>
          ) : null}
        </>
      ) : null}
      <ConfirmModal
        className="min-w-0 grid-cols-1 break-words"
        open={reviewed !== null}
        title={reviewed?.enabled ? "Enable integration?" : "Disable integration?"}
        message={`${reviewed?.enabled ? "Enable" : "Disable"} ${reviewed?.connection.label ?? "this connection"} for this installation? ${reviewed?.connection.workspaceId ? "Its saved workspace binding remains unchanged." : "Unbound connection: Personal Citadel policy applies."} This changes the saved enabled state and requests runtime synchronization. It does not test connectivity or override policy and approvals.`}
        confirmLabel={reviewed?.enabled ? "Enable reviewed integration" : "Disable reviewed integration"}
        cancelLabel="Keep current state"
        pending={control.checking || control.attempt.pending}
        confirmDisabled={!ready || connections.isFetching || control.checking || control.attempt.locked}
        onCancel={control.cancel}
        onConfirm={() => void control.confirm()}
      />
    </section>
  );
}

function IntegrationRow({
  connection,
  disabled,
  onReview,
  onManage,
  onSettled,
  readback,
}: {
  connection: IntegrationConnection;
  disabled: boolean;
  onReview: () => void;
  /** Opens this connection in connection management (details, edit, diagnostics, delete). */
  onManage: () => void;
  /** Closes a review that a settled lost toggle made stale. */
  onSettled: () => void;
  /** The canonical directory read that must succeed before a settled outcome unlocks this row. */
  readback: () => Promise<unknown>;
}) {
  const attempt = useIntegrationConnectionMutation(connection.connectionId);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h4 className="break-words text-sm font-semibold text-fg">{connection.label}</h4>
          <p className="mt-1 text-sm text-fg-secondary">
            {connection.enabled ? "Enabled" : "Disabled"} · Not checked yet
          </p>
          <p className="text-xs text-fg-muted">
            Saved status: {SAVED_CONNECTION_STATUS_LABELS[connection.status] ?? "Unknown"}. Choose Manage to run
            diagnostics.
          </p>
          <p className="mt-1 break-words text-xs text-fg-muted">
            {connection.workspaceId ? "Workspace-bound connection" : "Unbound · Personal Citadel policy"}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" aria-label={`Manage ${connection.label}`} onClick={onManage}>
            Manage
          </Button>
          <Button
            size="sm"
            disabled={disabled || attempt.locked || !canToggleIntegration(connection)}
            aria-label={`Review ${connection.enabled ? "disable" : "enable"} ${connection.label}`}
            onClick={onReview}
          >
            {connection.enabled ? "Review disable" : "Review enable"}
          </Button>
        </div>
      </div>
      <div className="mt-2 text-xs text-fg-muted">
        <TechnicalDetails label="Connection details">
          <dl className="grid min-w-0 gap-1">
            <dt>Connection ID</dt>
            <dd className="break-all font-mono">{connection.connectionId}</dd>
            <dt>Version</dt>
            <dd className="break-all font-mono">{connection.revision}</dd>
            {connection.workspaceId ? (
              <>
                <dt>Bound workspace</dt>
                <dd className="break-all font-mono">{connection.workspaceId}</dd>
              </>
            ) : null}
          </dl>
        </TechnicalDetails>
      </div>
      {attempt.pending ? (
        <p role="status" className="mt-2 text-sm text-fg-muted">
          Waiting for GoatCitadel to confirm…
        </p>
      ) : null}
      {attempt.phase === "uncertain" ? (
        <p role="alert" className="mt-2 text-sm text-status-waiting">
          {attempt.message}
        </p>
      ) : null}
      {attempt.phase === "uncertain" && attempt.transport ? (
        <Button
          size="sm"
          className="mt-2"
          disabled={attempt.checking}
          onClick={() =>
            void checkIntegrationAttemptOutcome(connection.connectionId, readback).then((settled) => {
              if (!settled) return;
              setNotice(settled);
              onSettled();
            })
          }
        >
          {attempt.checking ? "Checking outcome…" : "Check outcome"}
        </Button>
      ) : null}
      {notice && attempt.phase !== "uncertain" ? (
        <p role="status" className="mt-2 text-sm text-fg-secondary">
          {notice}
        </p>
      ) : null}
    </li>
  );
}
