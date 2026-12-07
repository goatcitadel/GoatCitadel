import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { TriggerCreateResponse, TriggerPublicRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import {
  createTrigger,
  fetchTriggers,
  rebindGmailTrigger,
  rotateTriggerSecret,
  setTriggerEnabled,
} from "@goatcitadel/mission-control-shared/api/triggers";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { requestCockpitToast } from "../../ui/toast-runtime";
import { useIsMounted } from "../../../hooks/use-is-mounted";
import { featureSwitchHref, useFeatureSwitchOn } from "../settings/feature-switches";
import { CreateTriggerForm, RebindGmailDialog } from "./WorkTriggerBindingDialogs";
import { ConfirmTriggerChange, Footer, WebhookInstructions } from "./WorkTriggerDialogs";
import {
  contentLevel,
  deliveryReason,
  GmailDeliveryGap,
  receiptLabels,
  sourceLabels,
  triggerName,
  WorkTriggerDeliveryHistory,
} from "./WorkTriggerDeliveryHistory";
import { WorkTriggerSearch } from "./WorkTriggerSearch";
import { runTriggerTest, useTriggerTestAttempts, useTriggerTestScope } from "./trigger-test-attempts";
import "./work-triggers.css";

type Overlay =
  | { type: "create" }
  | { type: "manage" | "rotate" | "toggle" | "rebind"; item: TriggerPublicRecord }
  | { type: "test"; item: TriggerPublicRecord; scopeKey: string }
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
  const [triggerSearch, setTriggerSearch] = useState("");
  const [jobSearch, setJobSearch] = useState("");
  const query = useQuery({
    queryKey: ["cockpit-work-triggers", workspaceId, triggerSearch, jobSearch],
    queryFn: ({ signal }) => fetchTriggers(workspaceId, { triggerSearch, jobSearch }, signal),
    placeholderData: keepPreviousData,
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
  const testScope = useTriggerTestScope(
    workspaceId,
    isApiRequestError(query.error) && (query.error.status === 401 || query.error.status === 403),
  );
  const displayedTestAttempt = useTriggerTestAttempts(testScope);

  function setOutcome(message: string) {
    if (!isMounted()) return;
    setNotice(message);
    requestCockpitToast((toast) => toast(message), isMounted);
  }
  const items = query.data?.triggers ?? [];
  const jobs = query.data?.jobs ?? [];
  const gmail = query.data?.gmailConnections ?? [];
  const byId = new Map(items.map((item) => [item.triggerId, item]));
  const effectiveSelection = byId.has(selected) ? selected : "";
  if (selected && !effectiveSelection && query.isSuccess && !query.isPlaceholderData) setSelected("");
  const activeItem = overlay && "item" in overlay ? overlay.item : undefined;
  const manageItem = activeItem && (byId.get(activeItem.triggerId) ?? activeItem);
  const testAttempt = activeItem && displayedTestAttempt(activeItem.triggerId);
  const deliveries = query.data?.deliveries ?? [];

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
    if (!testScope || invalidated || busy) return;
    if (!testAttempt && byId.get(item.triggerId)?.revision !== item.revision) {
      await invalidateReview();
      return;
    }
    setNotice("");
    setError("");
    const result = await runTriggerTest(testScope, workspaceId, item);
    if (!result || !testScope.current()) return;
    if (result.type === "conflict") {
      await invalidateReview();
      return;
    }
    if (result.type === "receipt") {
      const { receipt } = result;
      setSelected("");
      setOutcome(`Test event ${receiptLabels[receipt.outcome].toLowerCase()}. ${deliveryReason(receipt)}`);
      show();
    } else {
      setError(result.message);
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
      <WorkTriggerSearch
        target="triggers"
        applied={triggerSearch}
        busy={query.isPlaceholderData}
        search={(value) => {
          if (value === triggerSearch) void query.refetch();
          else setTriggerSearch(value);
        }}
      />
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
      {query.data && items.length === 0 && !query.isPlaceholderData ? (
        <p className="text-sm text-fg-secondary">
          {triggerSearch
            ? "No triggers match this search."
            : "Create a trigger to start a reviewed job from a webhook or Gmail."}
        </p>
      ) : null}
      {query.data?.hasMoreTriggers ? (
        <p className="text-sm text-fg-secondary">
          This list may omit other triggers. Search to find a specific trigger.
        </p>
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
                  disabled={!testScope || query.isPlaceholderData || attempt?.pending || (!attempt && !item.enabled)}
                  onClick={() => {
                    if (testScope) show({ type: "test", item, scopeKey: testScope.key });
                  }}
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
      {items.length > 0 || deliveries.length > 0 ? (
        <WorkTriggerDeliveryHistory
          items={items}
          deliveries={deliveries}
          selected={effectiveSelection}
          onSelect={setSelected}
        />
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
          <div className="mt-3">
            <WorkTriggerSearch
              target="jobs"
              applied={jobSearch}
              busy={busy || query.isPlaceholderData}
              search={(value) => {
                if (value === jobSearch) void query.refetch();
                else setJobSearch(value);
              }}
            />
          </div>
          <CreateTriggerForm
            jobs={jobs}
            hasMoreJobs={query.data?.hasMoreJobs ?? false}
            gmail={gmail}
            busy={busy}
            searching={query.isPlaceholderData}
            jobSearch={jobSearch}
            jobSearchFailed={query.isError}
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
      {overlay &&
      activeItem &&
      ((overlay.type === "test" && overlay.scopeKey === testScope?.key) ||
        overlay.type === "rotate" ||
        overlay.type === "toggle") ? (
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
