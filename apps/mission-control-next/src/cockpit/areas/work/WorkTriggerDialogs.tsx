import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TriggerCreateInput, TriggerManagementResponse, TriggerPublicRecord } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { connectorSetupHref } from "../../app/routes";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { requestCockpitToast } from "../../ui/toast-runtime";
import { useIsMounted } from "../../../hooks/use-is-mounted";

const control = "min-h-9 max-w-full rounded-md border border-line bg-raised px-2 text-sm text-fg";
export const triggerSelectClass = control + " w-max";

type ReviewedJob = TriggerManagementResponse["jobs"][number];
type GmailConnection = TriggerManagementResponse["gmailConnections"][number];

export function CreateTriggerForm({
  jobs,
  hasMoreJobs,
  gmail,
  busy,
  error,
  reviewVersion,
  close,
  submit,
}: {
  jobs: ReviewedJob[];
  hasMoreJobs: boolean;
  gmail: GmailConnection[];
  busy: boolean;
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
    if (busy || !job || (kind === "gmail" && !connection)) return;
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
      <Field label="Reviewed job" help="This switches the selected job from its timer to event delivery." required>
        {(props) => (
          <select
            {...props}
            className={triggerSelectClass}
            required
            disabled={busy}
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
      {jobChoice && !job ? (
        <p role="status" className="text-sm text-status-waiting">
          The selected job changed. Choose a reviewed job again.
        </p>
      ) : null}
      {jobs.length === 0 ? (
        <p className="text-sm text-fg-secondary">
          {hasMoreJobs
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
        <Button type="submit" variant="primary" disabled={busy || !job || (kind === "gmail" && !connection)}>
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
      <Field label="Gmail connection" required>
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
      {changed ? (
        <p role="status" className="text-sm text-status-waiting">
          The selected connection changed. Choose it again.
        </p>
      ) : null}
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

export function ConfirmTriggerChange({
  action,
  item,
  name,
  busy,
  error,
  invalidated,
  reconcile,
  close,
  confirm,
}: {
  action: "test" | "rotate" | "toggle";
  item: TriggerPublicRecord;
  name: string;
  busy: boolean;
  error: string;
  invalidated: boolean;
  reconcile: boolean;
  close: () => void;
  confirm: () => void;
}) {
  const label =
    action === "test"
      ? reconcile
        ? "Check test result"
        : "Send test event"
      : action === "rotate"
        ? "Rotate secret"
        : item.enabled
          ? "Disable trigger"
          : "Enable trigger";
  const description =
    action === "test"
      ? reconcile
        ? `The result is unknown. Checking can complete the original test for ${name} if it did not reach GoatCitadel.`
        : `An accepted test event can start ${name} and count toward today's run cap.`
      : action === "rotate"
        ? `The current signing secret for ${name} stops working immediately. Update the sender with the new secret.`
        : item.enabled
          ? `${name} will stop accepting new deliveries. Existing runs continue.`
          : `${name} will start accepting new deliveries.`;
  return (
    <Dialog
      open
      title={label}
      description={description}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      {action === "test" && !invalidated ? (
        <details className="mt-3">
          <summary className="w-fit cursor-pointer text-sm text-accent">Sample payload</summary>
          <pre className="mt-2 whitespace-pre-wrap wrap-anywhere rounded-md bg-sunken p-2 text-xs">
            {'{"test":true,"ticket":{"id":"sample-01"}}'}
          </pre>
        </details>
      ) : null}
      {error ? <TriggerFormError message={error} /> : null}
      <Footer>
        <Button disabled={busy} onClick={close}>
          {invalidated ? "Close" : "Cancel"}
        </Button>
        {!invalidated ? (
          <Button variant={action === "rotate" ? "danger" : "primary"} disabled={busy} onClick={confirm}>
            {busy ? "Working…" : label}
          </Button>
        ) : null}
      </Footer>
    </Dialog>
  );
}

export function WebhookInstructions({ triggerId, secret }: { triggerId: string; secret?: string }) {
  const url = new URL(
    `/api/v1/triggers/${encodeURIComponent(triggerId)}/fire`,
    getGatewayApiBaseUrl() || window.location.origin,
  ).href;
  const [copyStatus, setCopyStatus] = useState("");
  const isMounted = useIsMounted();
  const reportCopy = (message: string) => {
    if (!isMounted()) return;
    setCopyStatus(message);
    requestCockpitToast((toast) => toast(message), isMounted);
  };
  function copy(value: string, noun: string) {
    void navigator.clipboard?.writeText(value).then(
      () => reportCopy(noun + " copied."),
      () => reportCopy("Copy unavailable. Select and copy the text."),
    );
    if (!navigator.clipboard) reportCopy("Copy unavailable. Select and copy the text.");
  }
  return (
    <div className="mt-3 grid gap-2 text-sm">
      <div>
        <h3 className="font-semibold">Webhook URL</h3>
        <code className="block wrap-anywhere">{url}</code>
        <Button size="sm" onClick={() => copy(url, "URL")}>
          Copy URL
        </Button>
      </div>
      {secret ? (
        <div>
          <h3 className="font-semibold">Signing secret</h3>
          <code className="block wrap-anywhere">{secret}</code>
          <Button size="sm" onClick={() => copy(secret, "Secret")}>
            Copy secret
          </Button>
        </div>
      ) : null}
      <details>
        <summary className="w-fit cursor-pointer text-accent">Signing recipe and curl example</summary>
        <p className="mt-2 text-fg-secondary">
          Sign <code>v1:&lt;Unix timestamp in seconds&gt;:&lt;JSON [trigger ID, event ID]&gt;</code>, a newline, then
          the exact body with HMAC-SHA256. Use compact JSON and a fresh event ID for each new delivery. Keep the
          timestamp within five minutes of GoatCitadel’s clock.
        </p>
        <p className="mt-2 text-fg-secondary">
          Trigger ID <code className="wrap-anywhere">{triggerId}</code>. Set the signature header to <code>v1=</code>{" "}
          followed by the lowercase hex digest.
        </p>
        <pre className="mt-2 whitespace-pre-wrap wrap-anywhere rounded-md bg-sunken p-2 text-xs">
          {[
            'curl --request POST "$WEBHOOK_URL"',
            '--header "Content-Type: application/json"',
            '--header "X-GoatCitadel-Event-Id: $EVENT_ID"',
            '--header "X-GoatCitadel-Timestamp: $TIMESTAMP"',
            '--header "X-GoatCitadel-Signature: v1=$HEX_DIGEST"',
            "--data-binary @payload.json",
          ].join(" \\" + "\n  ")}
        </pre>
      </details>
      <span>{copyStatus}</span>
    </div>
  );
}

function TriggerFormError({ message }: { message: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [message]);
  return (
    <p ref={ref} tabIndex={-1} className="mt-2 text-sm text-status-failed">
      {message}
    </p>
  );
}

export function Footer({ children }: { children: ReactNode }) {
  return <div className="mt-3 flex flex-wrap justify-end gap-2">{children}</div>;
}
