import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TriggerCreateInput, TriggerPublicRecord } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field } from "../../ui/Field";
import { requestCockpitToast } from "../../ui/toast-runtime";
import { useIsMounted } from "../../../hooks/use-is-mounted";

const control = "min-h-9 max-w-full rounded-md border border-line bg-raised px-2 text-sm text-fg";
export const triggerSelectClass = control + " w-max";

export function CreateTriggerForm({
  jobs,
  gmail,
  busy,
  error,
  close,
  submit,
}: {
  jobs: Array<{ jobId: string; name: string; revision: number }>;
  gmail: Array<{ connectionId: string; label: string }>;
  busy: boolean;
  error: string;
  close: () => void;
  submit: (input: TriggerCreateInput) => void;
}) {
  const [kind, setKind] = useState<TriggerCreateInput["kind"]>("webhook");
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const job = jobs.find(({ jobId }) => jobId === data.get("job"));
    if (!job) return;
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
      ...(kind === "gmail" && {
        gmail: {
          connectionId: String(data.get("connectionId") ?? ""),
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
            onChange={(event) => setKind(event.target.value === "gmail" ? "gmail" : "webhook")}
          >
            <option value="webhook">Signed webhook</option>
            <option value="gmail">Gmail</option>
          </select>
        )}
      </Field>
      <Field label="Reviewed job" help="This switches the selected job from its timer to event delivery." required>
        {(props) => (
          <select {...props} className={triggerSelectClass} required name="job" defaultValue="">
            <option value="">Choose a job</option>
            {jobs.map((job) => (
              <option key={job.jobId} value={job.jobId}>
                {job.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {jobs.length === 0 ? (
        <p className="text-sm text-fg-secondary">No eligible reviewed jobs in this workspace.</p>
      ) : null}
      {kind === "gmail" ? (
        <>
          <Field label="Gmail connection" required>
            {(props) => (
              <select {...props} className={triggerSelectClass} name="connectionId" required defaultValue="">
                <option value="">Choose a connection</option>
                {gmail.map((item) => (
                  <option key={item.connectionId} value={item.connectionId}>
                    {item.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {gmail.length === 0 ? (
            <p className="text-sm text-fg-secondary">Connect Gmail in Capabilities first.</p>
          ) : null}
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
          disabled={busy || jobs.length === 0 || (kind === "gmail" && gmail.length === 0)}
        >
          {busy ? "Creating…" : "Create trigger"}
        </Button>
      </Footer>
    </form>
  );
}

export function ConfirmTriggerChange({
  action,
  item,
  name,
  busy,
  error,
  close,
  confirm,
}: {
  action: "test" | "rotate" | "toggle";
  item: TriggerPublicRecord;
  name: string;
  busy: boolean;
  error: string;
  close: () => void;
  confirm: () => void;
}) {
  const label =
    action === "test"
      ? "Send test event"
      : action === "rotate"
        ? "Rotate secret"
        : item.enabled
          ? "Disable trigger"
          : "Enable trigger";
  const description =
    action === "test"
      ? `An accepted test event can start ${name} and count toward today's run cap.`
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
      {action === "test" ? (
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
          Cancel
        </Button>
        <Button variant={action === "rotate" ? "danger" : "primary"} disabled={busy} onClick={confirm}>
          {busy ? "Working…" : label}
        </Button>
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
