import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TriggerPublicRecord } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { requestCockpitToast } from "../../ui/toast-runtime";
import { useIsMounted } from "../../../hooks/use-is-mounted";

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
        ? `Check the original test for ${name}. If GoatCitadel has no receipt, it can complete the same test request.`
        : `An accepted test event can start ${name} and count toward today's run cap.`
      : action === "rotate"
        ? `The current signing secret for ${name} stops working immediately. Update the sender with the new secret.`
        : item.enabled
          ? `${name} will stop accepting new deliveries. Pending deliveries may be dropped. Runs that have started continue.`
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

export function TriggerFormError({ message }: { message: string }) {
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
