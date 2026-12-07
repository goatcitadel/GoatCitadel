import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TriggerCreateResponse, TriggerPublicDelivery, TriggerPublicRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import {
  createTrigger,
  fetchTriggers,
  rebindGmailTrigger,
  rotateTriggerSecret,
  sendTriggerTest,
  setTriggerEnabled,
} from "@goatcitadel/mission-control-shared/api/triggers";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { TimeText } from "../../ui/TimeText";
import { requestCockpitToast } from "../../ui/toast-runtime";
import { useIsMounted } from "../../../hooks/use-is-mounted";
import { featureSwitchHref, useFeatureSwitchOn } from "../settings/feature-switches";
import {
  ConfirmTriggerChange,
  CreateTriggerForm,
  Footer,
  RebindGmailDialog,
  WebhookInstructions,
  triggerSelectClass,
} from "./WorkTriggerDialogs";
import { saveTestAttempt, testAttemptFor, useTriggerTestAttempts } from "./trigger-test-attempts";
import "./work-triggers.css";

const sourceLabels = { webhook: "Webhook", gmail: "Gmail" } as const;
const receiptLabels = { accepted: "Accepted", duplicate: "Duplicate", rejected: "Rejected" } as const;
const receiptColors = {
  accepted: "text-status-done",
  duplicate: "text-status-waiting",
  rejected: "text-status-failed",
} as const;

type Overlay =
  | { type: "create" }
  | { type: "manage" | "test" | "rotate" | "toggle" | "rebind"; item: TriggerPublicRecord }
  | { type: "reveal"; item: TriggerPublicRecord; secret: string };

export function WorkTriggers({ workspaceId }: { workspaceId: string }) {
  const enabled = useFeatureSwitchOn("inboundTriggersV1Enabled");
  if (enabled === false) {
    return (
      <section aria-labelledby="work-triggers-off" className="grid gap-3 border-b border-line-subtle pb-5">
        <h2 className="font-display text-lg font-semibold" id="work-triggers-off">
          Triggers
        </h2>
        <p className="text-sm text-fg-secondary">
          Inbound triggers are turned off.{" "}
          <a className="text-accent underline" href={featureSwitchHref("inboundTriggersV1Enabled")}>
            Open the inbound triggers switch
          </a>
        </p>
      </section>
    );
  }
  return <ActiveTriggers key={workspaceId} workspaceId={workspaceId} />;
}

function ActiveTriggers({ workspaceId }: { workspaceId: string }) {
  const query = useQuery({
    queryKey: ["cockpit-work-triggers", workspaceId],
    queryFn: ({ signal }) => fetchTriggers(workspaceId, signal),
    refetchInterval: 10_000,
  });
  const [selected, setSelected] = useState("");
  const [overlay, setOverlay] = useState<Overlay>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reviewVersion, setReviewVersion] = useState(0);
  const [invalidated, setInvalidated] = useState(false);
  const isMounted = useIsMounted();
  const displayedTestAttempt = useTriggerTestAttempts(workspaceId);

  function setOutcome(message: string) {
    if (!isMounted()) return;
    setNotice(message);
    requestCockpitToast((toast) => toast(message), isMounted);
  }
  const items = query.data?.triggers ?? [];
  const jobs = query.data?.jobs ?? [];
  const gmail = query.data?.gmailConnections ?? [];
  const deliveries = query.data?.deliveries.filter((item) => !selected || item.triggerId === selected) ?? [];
  const byId = new Map(items.map((item) => [item.triggerId, item]));
  const activeItem = overlay && "item" in overlay ? overlay.item : undefined;
  const manageItem = activeItem && (byId.get(activeItem.triggerId) ?? activeItem);
  const testAttempt = activeItem && displayedTestAttempt(activeItem.triggerId);

  function show(next?: Overlay) {
    setOverlay(next);
    setError("");
    setInvalidated(false);
  }

  async function invalidateReview() {
    if (overlay?.type === "create") {
      setReviewVersion((current) => current + 1);
      setError("The reviewed choices changed. Choose again from the refreshed list.");
    } else {
      setInvalidated(true);
      setError("This changed while you were reviewing it. Close this dialog and review the current details.");
    }
    await query.refetch();
  }

  async function change(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await run();
      await query.refetch();
    } catch (cause) {
      const failure = describeApiError(cause, "The trigger change could not be saved.");
      if (failure.category === "conflict") await invalidateReview();
      else setError(failure.summary);
    } finally {
      setBusy(false);
    }
  }

  function changeReviewed(item: TriggerPublicRecord, run: () => Promise<void>) {
    if (invalidated || busy) return;
    if (byId.get(item.triggerId)?.revision !== item.revision) {
      void invalidateReview();
      return;
    }
    void change(run);
  }

  async function runTest(item: TriggerPublicRecord) {
    const { triggerId } = item;
    const previous = testAttemptFor(workspaceId, triggerId);
    if (invalidated || busy || previous?.pending) return;
    if (!previous && byId.get(triggerId)?.revision !== item.revision) {
      await invalidateReview();
      return;
    }
    const attempt = {
      revision: previous?.revision ?? item.revision,
      attemptKey: previous?.attemptKey ?? crypto.randomUUID(),
      pending: true,
      reconciling: !!previous,
    };
    const isCurrent = () => testAttemptFor(workspaceId, triggerId) === attempt;
    saveTestAttempt(workspaceId, triggerId, attempt);
    setNotice("");
    setError("");
    try {
      const receipt = await sendTriggerTest(workspaceId, triggerId, attempt.revision, attempt.attemptKey);
      if (!isCurrent()) return;
      if (!receipt?.deliveryId || receipt.triggerId !== triggerId || !Object.hasOwn(receiptLabels, receipt.outcome)) {
        throw new Error("The test receipt is unavailable.");
      }
      saveTestAttempt(workspaceId, triggerId);
      setSelected("");
      setOutcome(`Test event ${receiptLabels[receipt.outcome].toLowerCase()}. ${deliveryReason(receipt)}`);
      show();
    } catch (cause) {
      if (!isCurrent()) return;
      if (isRevisionConflict(cause)) {
        saveTestAttempt(workspaceId, triggerId);
        await invalidateReview();
        return;
      }
      if (!previous && isDefinitiveRefusal(cause)) {
        saveTestAttempt(workspaceId, triggerId);
        setError(describeApiError(cause, "The test could not be sent.").summary);
        return;
      }
      saveTestAttempt(workspaceId, triggerId, { ...attempt, pending: false, reconciling: true });
      setError("The outcome is still unknown. Check the original test result again.");
    }
    await query.refetch();
  }

  function finishSetup(result: TriggerCreateResponse, message: string) {
    show(result.signingSecret ? { type: "reveal", item: result.trigger, secret: result.signingSecret } : undefined);
    setOutcome(message);
  }

  return (
    <section aria-labelledby="work-triggers" className="grid gap-3 border-b border-line-subtle pb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold" id="work-triggers">
          Triggers
        </h2>
        <Button variant="primary" disabled={!query.data} onClick={() => show({ type: "create" })}>
          Create trigger
        </Button>
      </div>
      {query.isPending ? <p aria-busy="true">Loading triggers…</p> : null}
      {query.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p>
            {query.data ? "Could not refresh triggers. Showing the last loaded results." : "Could not load triggers."}
          </p>
          <Button
            onClick={() => {
              void query.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {query.data && items.length === 0 ? (
        <p className="text-sm text-fg-secondary">Create a trigger to start a reviewed job from a webhook or Gmail.</p>
      ) : null}
      {query.data?.hasMoreTriggers ? (
        <p className="text-sm text-fg-secondary">This list shows only the first set of triggers in this workspace.</p>
      ) : null}
      {items.map((item) => {
        const attempt = displayedTestAttempt(item.triggerId);
        const testLabel = attempt ? "Check test result" : "Send test event";
        return (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle py-3"
            key={item.triggerId}
          >
            <div className="min-w-0 grow">
              <h3 className="wrap-anywhere font-semibold">{triggerName(item)}</h3>
              <p className="text-sm text-fg-secondary">
                {sourceLabels[item.kind]} · {item.dailyRunCap} {item.dailyRunCap === 1 ? "run" : "runs"} per day
                {item.kind === "gmail" && item.gmail ? " · " + contentLevel(item.gmail) : ""}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className={item.enabled ? "text-sm font-medium text-status-done" : "text-sm text-fg-secondary"}>
                {item.enabled ? "Enabled" : "Disabled"}
              </span>
              {item.kind === "webhook" ? (
                <Button
                  aria-label={`${testLabel}: ${triggerName(item)}`}
                  disabled={attempt?.pending || (!attempt && !item.enabled)}
                  onClick={() => show({ type: "test", item })}
                >
                  {testLabel}
                </Button>
              ) : null}
              <Button aria-label={`Manage: ${triggerName(item)}`} onClick={() => show({ type: "manage", item })}>
                Manage
              </Button>
            </div>
            {item.gmail?.lastDeliveryGapAt ? <GmailDeliveryGap at={item.gmail.lastDeliveryGapAt} /> : null}
          </div>
        );
      })}
      {items.length > 0 ? (
        <section aria-labelledby="trigger-deliveries" className="mt-1 grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display text-lg font-semibold" id="trigger-deliveries">
              Recent deliveries
            </h3>
            {items.length > 1 ? (
              <select
                className={triggerSelectClass}
                value={selected}
                onChange={(event) => setSelected(event.target.value)}
                aria-label="Filter by trigger"
              >
                <option value="">All triggers</option>
                {items.map((item) => (
                  <option key={item.triggerId} value={item.triggerId}>
                    {triggerName(item)}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          {deliveries.length === 0 ? (
            <p className="text-sm text-fg-secondary">No deliveries yet.</p>
          ) : (
            <ul className="m-0 list-none p-0">
              {deliveries.map((receipt) => (
                <li
                  className="cockpit-trigger-delivery grid items-start gap-x-3 gap-y-1 border-t border-line-subtle py-2 text-sm"
                  key={receipt.deliveryId}
                >
                  <span className={`col-start-1 row-start-1 font-semibold ${receiptColors[receipt.outcome]}`}>
                    {receiptLabels[receipt.outcome]}
                  </span>
                  <span className="col-span-2 row-start-2 wrap-anywhere sm:col-span-1 sm:col-start-2 sm:row-start-1">
                    {triggerName(byId.get(receipt.triggerId))}
                    {receipt.test ? " · Test event" : ""}
                  </span>
                  <span className="col-span-2 row-start-3 text-fg-secondary sm:col-span-1 sm:col-start-3 sm:row-start-1">
                    {deliveryReason(receipt)}
                  </span>
                  <TimeText
                    className="col-start-2 row-start-1 text-right text-xs text-fg-muted sm:col-start-4"
                    value={receipt.receivedAt}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
      <p className="text-sm text-fg-secondary">{notice}</p>
      {overlay?.type === "create" ? (
        <Dialog
          open
          title="Create trigger"
          contentClassName="cockpit-trigger-create-dialog"
          description="Choose the reviewed job this trigger can start."
          onOpenChange={(open) => {
            if (!open && !busy) show();
          }}
        >
          <CreateTriggerForm
            jobs={jobs}
            hasMoreJobs={query.data?.hasMoreJobs ?? false}
            gmail={gmail}
            busy={busy}
            error={error}
            reviewVersion={reviewVersion}
            close={() => show()}
            submit={(input) => {
              void change(async () => finishSetup(await createTrigger(workspaceId, input), "Trigger created."));
            }}
          />
        </Dialog>
      ) : null}
      {overlay?.type === "reveal" && activeItem ? (
        <Dialog
          open
          title="Connect your webhook"
          description="Copy the signing secret now. It is shown once."
          onOpenChange={(open) => {
            if (!open) show();
          }}
        >
          <WebhookInstructions triggerId={activeItem.triggerId} secret={overlay.secret} />
          <Footer>
            <Button variant="primary" onClick={() => show()}>
              Done
            </Button>
          </Footer>
        </Dialog>
      ) : null}
      {overlay?.type === "manage" && manageItem ? (
        <Dialog
          open
          title={triggerName(manageItem)}
          description={`${sourceLabels[manageItem.kind]} · ${manageItem.dailyRunCap} per day`}
          onOpenChange={(open) => {
            if (!open) show();
          }}
        >
          {manageItem.kind === "webhook" ? (
            <WebhookInstructions triggerId={manageItem.triggerId} />
          ) : manageItem.gmail ? (
            <div className="mt-3 grid gap-2 text-sm">
              <p>
                Label <code className="wrap-anywhere">{manageItem.gmail.labelId}</code> ·{" "}
                {contentLevel(manageItem.gmail)}
              </p>
              {manageItem.gmail.lastDeliveryGapAt ? <GmailDeliveryGap at={manageItem.gmail.lastDeliveryGapAt} /> : null}
            </div>
          ) : (
            <p className="mt-3 text-sm">Gmail binding details unavailable.</p>
          )}
          <Footer>
            <Button onClick={() => show({ type: "toggle", item: manageItem })}>
              {manageItem.enabled ? "Disable trigger" : "Enable trigger"}
            </Button>
            {manageItem.kind === "webhook" ? (
              <Button onClick={() => show({ type: "rotate", item: manageItem })}>Rotate secret</Button>
            ) : manageItem.gmail ? (
              <Button onClick={() => show({ type: "rebind", item: manageItem })}>Rebind Gmail</Button>
            ) : null}
            <Button onClick={() => show()}>Done</Button>
          </Footer>
        </Dialog>
      ) : null}
      {overlay?.type === "rebind" && activeItem ? (
        <RebindGmailDialog
          name={triggerName(activeItem)}
          connections={gmail}
          busy={busy}
          error={error}
          invalidated={invalidated}
          close={() => show()}
          rebind={(connection) => {
            changeReviewed(activeItem, async () => {
              await rebindGmailTrigger(workspaceId, activeItem.triggerId, {
                revision: activeItem.revision,
                connectionId: connection.connectionId,
                expectedConnectionRevision: connection.revision,
              });
              show();
              setOutcome("Gmail connection rebound.");
            });
          }}
        />
      ) : null}
      {overlay && activeItem && (overlay.type === "test" || overlay.type === "rotate" || overlay.type === "toggle") ? (
        <ConfirmTriggerChange
          key={overlay.type}
          action={overlay.type}
          item={activeItem}
          name={triggerName(activeItem)}
          busy={busy || (overlay.type === "test" && !!testAttempt?.pending)}
          error={error}
          invalidated={invalidated}
          reconcile={overlay.type === "test" && !!testAttempt?.reconciling}
          close={() => show()}
          confirm={() => {
            if (overlay.type === "test") {
              void runTest(activeItem);
              return;
            }
            changeReviewed(activeItem, async () => {
              if (overlay.type === "rotate") {
                finishSetup(
                  await rotateTriggerSecret(workspaceId, activeItem.triggerId, activeItem.revision),
                  "Signing secret rotated.",
                );
              } else {
                await setTriggerEnabled(workspaceId, activeItem.triggerId, activeItem.revision, !activeItem.enabled);
                setOutcome(activeItem.enabled ? "Trigger disabled." : "Trigger enabled.");
                show();
              }
            });
          }}
        />
      ) : null}
    </section>
  );
}

function isRevisionConflict(cause: unknown) {
  return (
    isApiRequestError(cause) &&
    cause.status === 409 &&
    typeof cause.body === "object" &&
    cause.body !== null &&
    "code" in cause.body &&
    cause.body.code === "TRIGGER_REVISION_CONFLICT"
  );
}

function isDefinitiveRefusal(cause: unknown) {
  return (
    isApiRequestError(cause) &&
    cause.kind === "http" &&
    cause.status !== undefined &&
    cause.status >= 400 &&
    cause.status < 500 &&
    cause.status !== 408 &&
    cause.status !== 409
  );
}

function GmailDeliveryGap({ at }: { at: string }) {
  return (
    <p className="basis-full text-sm text-status-waiting">
      Gmail history expired <TimeText value={at} />. Some messages may have been missed before delivery resumed.
    </p>
  );
}

function triggerName(item?: TriggerPublicRecord) {
  return item?.jobName ?? (item ? sourceLabels[item.kind] + " trigger" : "Trigger");
}

function contentLevel(gmail: NonNullable<TriggerPublicRecord["gmail"]>) {
  return gmail.includeFullContent ? "Full content when permitted" : "Headers and snippets";
}

export function deliveryReason(receipt: TriggerPublicDelivery): string {
  if (receipt.outcome === "duplicate") return "Event already received.";
  if (receipt.reason === "dispatch_pending") return "Waiting to start the job.";
  if (receipt.reason === "daily_run_cap") return "Daily run cap reached.";
  if (receipt.reason === "reviewed_job_unavailable") return "Reviewed job unavailable.";
  if (receipt.reason === "evidence_unavailable") return "The saved payload is unavailable.";
  if (receipt.reason === "reviewed_job_changed") return "The trigger or reviewed job changed.";
  if (receipt.reason === "reviewed_job_ended") return "The reviewed job has ended.";
  if (receipt.reason === "evidence_binding_changed") return "The delivery no longer matches the reviewed binding.";
  return receipt.outcome === "accepted" ? "Job accepted for execution." : "The delivery could not start the job.";
}
