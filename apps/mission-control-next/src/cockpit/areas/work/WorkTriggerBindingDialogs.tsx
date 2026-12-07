import { useState, type FormEvent } from "react";
import type { TriggerCreateInput, TriggerManagementResponse } from "@goatcitadel/contracts";
import { connectorSetupHref } from "../../app/routes";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { Footer, TriggerFormError } from "./WorkTriggerDialogs";

const control = "min-h-9 max-w-full rounded-md border border-line bg-raised px-2 text-sm text-fg";
export const triggerSelectClass = control + " w-max";

type ReviewedJob = TriggerManagementResponse["jobs"][number];
type GmailConnection = TriggerManagementResponse["gmailConnections"][number];

export function CreateTriggerForm({
  jobs,
  hasMoreJobs,
  gmail,
  busy,
  searching,
  jobSearch,
  jobSearchFailed,
  error,
  reviewVersion,
  close,
  submit,
}: {
  jobs: ReviewedJob[];
  hasMoreJobs: boolean;
  gmail: GmailConnection[];
  busy: boolean;
  searching: boolean;
  jobSearch: string;
  jobSearchFailed: boolean;
  error: string;
  reviewVersion: number;
  close: () => void;
  submit: (input: TriggerCreateInput) => void;
}) {
  const [kind, setKind] = useState<TriggerCreateInput["kind"]>("webhook");
  const [jobChoice, setJobChoice] = useState<{ item: ReviewedJob; reviewVersion: number }>();
  const [gmailChoice, setGmailChoice] = useState<{ item: GmailConnection; reviewVersion: number }>();
  const job =
    jobChoice?.reviewVersion === reviewVersion &&
    jobs.some(({ jobId, revision }) => jobId === jobChoice.item.jobId && revision === jobChoice.item.revision)
      ? jobChoice.item
      : undefined;
  const connection =
    gmailChoice?.reviewVersion === reviewVersion && currentConnection(gmail, gmailChoice.item)
      ? gmailChoice.item
      : undefined;
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || searching || jobSearchFailed || !job || (kind === "gmail" && !connection)) return;
    const data = new FormData(event.currentTarget);
    const includeFields = String(data.get("fields") ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    submit({
      kind,
      jobId: job.jobId,
      expectedJobRevision: job.revision,
      dailyRunCap: Number(data.get("cap")),
      includeFields,
      ...(kind === "gmail" &&
        connection && {
          gmail: {
            connectionId: connection.connectionId,
            expectedConnectionRevision: connection.revision,
            labelId: String(data.get("labelId") ?? "").trim(),
            includeFullContent: data.has("fullContent"),
          },
        }),
    });
  }
  return (
    <form className="mt-3 grid gap-3" onSubmit={handleSubmit}>
      <Field label="Source">
        {(props) => (
          <select
            {...props}
            className={triggerSelectClass}
            value={kind}
            onChange={(event) => {
              setKind(event.target.value === "gmail" ? "gmail" : "webhook");
              setGmailChoice(undefined);
            }}
          >
            <option value="webhook">Signed webhook</option>
            <option value="gmail">Gmail</option>
          </select>
        )}
      </Field>
      <Field
        label="Reviewed job"
        help={
          jobChoice && !job
            ? "The selected job changed. Choose a reviewed job again."
            : "This switches the selected job from its timer to event delivery."
        }
        required
      >
        {(props) => (
          <select
            {...props}
            className={triggerSelectClass}
            required
            disabled={busy || searching || jobSearchFailed}
            value={job?.jobId ?? ""}
            onChange={(event) => {
              const item = jobs.find(({ jobId }) => jobId === event.target.value);
              setJobChoice(item ? { item, reviewVersion } : undefined);
            }}
          >
            <option value="">Choose a job</option>
            {jobs.map((job) => (
              <option key={job.jobId} value={job.jobId}>
                {job.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {searching ? (
        <p className="text-sm text-fg-secondary" aria-busy="true">
          Searching reviewed jobs…
        </p>
      ) : null}
      {jobSearchFailed ? (
        <p className="text-sm text-status-waiting">Could not load reviewed jobs. Search again to retry.</p>
      ) : null}
      {jobs.length === 0 && !searching && !jobSearchFailed ? (
        <p className="text-sm text-fg-secondary">
          {jobSearch
            ? "No reviewed jobs match this search."
            : hasMoreJobs
              ? "No eligible reviewed jobs in the results shown."
              : "No eligible reviewed jobs in this workspace."}
        </p>
      ) : null}
      {hasMoreJobs && jobs.length > 0 ? (
        <p className="text-sm text-fg-secondary">This list may omit other reviewed jobs.</p>
      ) : null}
      {kind === "gmail" ? (
        <>
          <GmailConnectionField
            connections={gmail}
            selected={connection}
            changed={!!gmailChoice && !connection}
            busy={busy}
            select={(item) => setGmailChoice(item ? { item, reviewVersion } : undefined)}
          />
          <Field label="Gmail label ID" help="Use INBOX or a label ID such as Label_23." required>
            {(props) => (
              <input
                {...props}
                className={control}
                name="labelId"
                defaultValue="INBOX"
                pattern="[A-Za-z0-9_\-]{1,128}"
                required
              />
            )}
          </Field>
          <label className="flex items-start gap-2 text-sm">
            <input className="mt-1" type="checkbox" name="fullContent" />
            <span>
              Include full email content
              <span className="block text-fg-secondary">Requires full-content access on the Gmail connection.</span>
            </span>
          </label>
        </>
      ) : null}
      <Field label="Daily run cap" help="Resets at midnight UTC." required>
        {(props) => (
          <input
            {...props}
            className={control + " w-24"}
            type="number"
            name="cap"
            min="1"
            max="10000"
            defaultValue="10"
            required
          />
        )}
      </Field>
      <details>
        <summary className="w-fit cursor-pointer text-sm font-medium text-accent">Payload fields</summary>
        <div className="mt-2">
          <Field
            label="JSON paths"
            help="Separate paths with commas. Selected fields are passed to the job as untrusted data."
          >
            {(props) => (
              <input
                {...props}
                className={control + " w-full"}
                name="fields"
                maxLength={4000}
                placeholder="ticket.id, ticket.url"
              />
            )}
          </Field>
        </div>
      </details>
      {error ? <TriggerFormError message={error} /> : null}
      <Footer>
        <Button type="button" disabled={busy} onClick={close}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={busy || searching || jobSearchFailed || !job || (kind === "gmail" && !connection)}
        >
          {busy ? "Creating…" : "Create trigger"}
        </Button>
      </Footer>
    </form>
  );
}

function currentConnection(connections: GmailConnection[], selected: GmailConnection) {
  return connections.some(
    ({ connectionId, revision }) => connectionId === selected.connectionId && revision === selected.revision,
  );
}

function GmailConnectionField({
  connections,
  selected,
  changed,
  busy,
  select,
}: {
  connections: GmailConnection[];
  selected?: GmailConnection;
  changed: boolean;
  busy: boolean;
  select: (connection: GmailConnection | undefined) => void;
}) {
  return (
    <>
      <Field
        label="Gmail connection"
        help={changed ? "The selected connection changed. Choose it again." : undefined}
        required
      >
        {(props) => (
          <select
            {...props}
            className={triggerSelectClass}
            required
            disabled={busy}
            value={selected?.connectionId ?? ""}
            onChange={(event) => select(connections.find(({ connectionId }) => connectionId === event.target.value))}
          >
            <option value="">Choose a connection</option>
            {connections.map((item) => (
              <option key={item.connectionId} value={item.connectionId}>
                {item.accountLabel && item.accountLabel !== item.label
                  ? `${item.label} · ${item.accountLabel}`
                  : item.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      {connections.length === 0 ? (
        <p className="text-sm text-fg-secondary">
          No Gmail connections are available.{" "}
          <a className="text-accent underline" href={connectorSetupHref("integrations")}>
            Open connector setup
          </a>
        </p>
      ) : null}
    </>
  );
}

export function RebindGmailDialog({
  name,
  connections,
  busy,
  error,
  invalidated,
  close,
  rebind,
}: {
  name: string;
  connections: GmailConnection[];
  busy: boolean;
  error: string;
  invalidated: boolean;
  close: () => void;
  rebind: (connection: GmailConnection) => void;
}) {
  const [choice, select] = useState<GmailConnection>();
  const connection = choice && currentConnection(connections, choice) ? choice : undefined;
  return (
    <Dialog
      open
      title="Rebind Gmail"
      description={`Choose the Gmail connection for ${name}. Delivery starts from the new connection’s current Gmail history.`}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <form
        className="mt-3 grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !invalidated && connection) rebind(connection);
        }}
      >
        {!invalidated ? (
          <GmailConnectionField
            connections={connections}
            selected={connection}
            changed={!!choice && !connection}
            busy={busy}
            select={select}
          />
        ) : null}
        {error ? <TriggerFormError message={error} /> : null}
        <Footer>
          <Button type="button" disabled={busy} onClick={close}>
            {invalidated ? "Close" : "Cancel"}
          </Button>
          {!invalidated ? (
            <Button type="submit" variant="primary" disabled={busy || !connection}>
              {busy ? "Rebinding…" : "Rebind Gmail"}
            </Button>
          ) : null}
        </Footer>
      </form>
    </Dialog>
  );
}
