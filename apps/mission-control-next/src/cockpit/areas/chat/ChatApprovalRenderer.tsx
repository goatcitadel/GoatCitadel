import {
  hasUnsettledChatContextMutation,
  CHAT_CONTEXT_RELOAD_NOTE,
} from "@goatcitadel/mission-control-shared/state/scoped-operation-attempts";
import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import {
  getGatewayAccessRevision,
  getGatewayCallerScopeRevision,
  subscribeGatewayAccessChange,
  subscribeGatewayCallerScope,
} from "@goatcitadel/mission-control-shared/api/access-scope";
import { readCockpitHistory, subscribeCockpitHistory } from "../../app/cockpit-history";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ChatApprovalPausedFieldset } from "./ChatApprovalPausedFieldset";
import { importChatApprovalRendererBody, importChatApprovalSettlement } from "./load-chat-approval-renderer";
import {
  fitsShellApprovalCard,
  ShellApprovalCard,
  showsShellFolder,
  type ShellApprovalChoice,
} from "./ShellApprovalCard";

type DecisionCode = Awaited<ReturnType<typeof importChatApprovalRendererBody>>;
type SettlementCode = Awaited<ReturnType<typeof importChatApprovalSettlement>>;
type RendererCode = ({ kind: "decision" } & DecisionCode) | ({ kind: "settlement" } & SettlementCode);
type RendererKind = RendererCode["kind"];
type DecisionProps = ComponentProps<DecisionCode["ApprovalDecisionBar"]>;
type DecisionIntent = NonNullable<DecisionProps["deferredIntent"]>;
type ChatApprovalRendererProps = Omit<
  DecisionProps,
  "approval" | "workspaceId" | "deferredIntent" | "dangerReviewShown"
> & {
  /** Chat reads and decides its approvals in the conversation's workspace. */
  workspaceId: string;
  approvalId: string;
  approval?: ApprovalRequest | null;
  recordPending: boolean;
  /** Recovery while the record is missing or failed to load; see `ApprovalRecordRecovery`. */
  recovery?: RecordRecovery;
  /** Called when the settled decision's follow-on work changes, so Chat re-reads its thread and queue. */
  onFollowOnChange?: () => void;
  /** GoatCitadel is unreachable: a decision could not be sent, so the buttons wait for the connection. */
  connectionLost?: boolean;
};

type RecordRecovery = {
  /** The record read failed, as opposed to returning no record. */
  failed: boolean;
  retrying: boolean;
  onRetry: () => void;
  /** Denies the pending request by id. Denying is the safe choice, so it never waits for the full record. */
  onDeny?: () => void;
  denying: boolean;
};

/** A missing or unreadable record still leaves a way forward: read it again, or deny by id. */
function ApprovalRecordRecovery({ pending, recovery }: { pending: boolean; recovery?: RecordRecovery }) {
  return (
    <div className="space-y-2">
      <p role="status">
        {pending
          ? "Checking the current approval…"
          : !recovery
            ? "Current approval unavailable. Open the persisted record before deciding."
            : recovery.failed
              ? "The approval record couldn’t load, so approving is unavailable. Try again, or deny the request."
              : "The approval record wasn’t found. It may have been decided or expired elsewhere. Check again, or deny the request."}
      </p>
      {recovery && !pending ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" loading={recovery.retrying} loadingLabel="Checking…" onClick={recovery.onRetry}>
            {recovery.failed ? "Try again" : "Check again"}
          </Button>
          {recovery.onDeny ? (
            <Button size="sm" loading={recovery.denying} loadingLabel="Denying…" onClick={recovery.onDeny}>
              Deny
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// Shared code only; records, callbacks and decision attempts stay with their existing owners.
const rendererLoads: Partial<Record<RendererKind, Promise<RendererCode>>> = {};
function loadRendererCode(kind: RendererKind) {
  const startLoad = async (): Promise<RendererCode> =>
    kind === "decision"
      ? { kind, ...(await importChatApprovalRendererBody()) }
      : { kind, ...(await importChatApprovalSettlement()) };
  return (rendererLoads[kind] ??= startLoad().catch((cause) => {
    delete rendererLoads[kind];
    throw cause;
  }));
}

/** Everything on the record except its background explanations, which can arrive without changing what is decided. */
function approvalDecisionKey(record: ApprovalRequest | undefined): string {
  return JSON.stringify({
    ...record,
    explanationStatus: undefined,
    explanation: undefined,
    explanationError: undefined,
    shellExplanations: undefined,
  });
}

type Owner = { scope: string; kind: RendererKind | undefined };
type LoadState = { owner: Owner; code: RendererCode } | { owner: Owner; failed: true };
type ReloadReview = { owner: Owner; history: string; url: string; trigger: HTMLButtonElement };

/** The canonical GET and native request facts remain outside this code-only boundary. */
export function ChatApprovalRenderer({
  approvalId,
  approval,
  recordPending,
  recovery,
  onFollowOnChange,
  connectionLost,
  ...decisionProps
}: ChatApprovalRendererProps) {
  const callerRevision = useSyncExternalStore(
    subscribeGatewayCallerScope,
    getGatewayCallerScopeRevision,
    getGatewayCallerScopeRevision,
  );
  const accessRevision = useSyncExternalStore(
    subscribeGatewayAccessChange,
    getGatewayAccessRevision,
    getGatewayAccessRevision,
  );
  const history = useSyncExternalStore(subscribeCockpitHistory, readCockpitHistory, () => "server");
  const gateway = getGatewayApiBaseUrl();
  const scope = JSON.stringify([
    gateway,
    callerRevision,
    accessRevision,
    decisionProps.workspaceId,
    decisionProps.sessionId,
    approvalId,
  ]);
  const record = approval?.approvalId === approvalId ? approval : undefined;
  const kind = record ? (record.status === "pending" ? "decision" : "settlement") : undefined;
  const owner = useMemo<Owner>(() => ({ scope, kind }), [scope, kind]);
  const committedOwner = useRef(owner);
  const committedRecord = useRef({ record, connectionLost });
  // Before any layout effect: a decision bar mounting in this commit reads it from its own, which runs first.
  useInsertionEffect(() => {
    committedRecord.current = { record, connectionLost };
  }, [record, connectionLost]);
  const [intent, setIntent] = useState<{
    owner: Owner;
    record: ApprovalRequest;
    decision?: DecisionIntent;
    trigger: HTMLButtonElement;
  }>();
  const matchingIntent =
    intent?.owner === owner && approvalDecisionKey(intent.record) === approvalDecisionKey(record)
      ? intent.decision
      : undefined;
  // What the card showed first. If the action changes after that, one click is no longer offered for it.
  const actionKey = JSON.stringify([record?.kind, record?.riskLevel, record?.preview]);
  const [firstShown, setFirstShown] = useState({ owner, actionKey });
  if (firstShown.owner !== owner) setFirstShown({ owner, actionKey });
  const actionChanged = firstShown.owner === owner && firstShown.actionKey !== actionKey;
  const lightShellCard = kind === "decision" && !actionChanged && fitsShellApprovalCard(record, decisionProps);
  const shouldLoad = !lightShellCard || intent?.owner === owner;
  const requested = useRef<Owner | undefined>(undefined);
  const [focusOnLoad, setFocusOnLoad] = useState<{ owner: Owner; action: "approve" | "deny" }>();
  const mounted = useRef(true);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const activeReview = useRef<ReloadReview | undefined>(undefined);
  const returnFocus = useRef<ReloadReview | undefined>(undefined);
  const [review, setReview] = useState<ReloadReview>();
  const [state, setState] = useState<LoadState>();
  const current = useCallback(
    () =>
      mounted.current &&
      committedOwner.current === owner &&
      getGatewayApiBaseUrl() === gateway &&
      getGatewayCallerScopeRevision() === callerRevision &&
      getGatewayAccessRevision() === accessRevision,
    [owner, gateway, callerRevision, accessRevision],
  );
  const currentReview = (saved: ReloadReview) =>
    saved.owner === owner && current() && readCockpitHistory() === saved.history && window.location.href === saved.url;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeReview.current = undefined;
      returnFocus.current = undefined;
    };
  }, []);
  useLayoutEffect(() => {
    committedOwner.current = owner;
    activeReview.current = undefined;
    returnFocus.current = undefined;
    setReview(undefined);
  }, [owner, history]);
  useEffect(() => {
    if (!approvalId || !kind || !shouldLoad) return;
    let active = true;
    const owned = () => active && current();
    // The signal may be stale. Only the current record chooses which branch to load.
    void loadRendererCode(kind).then(
      (code) => {
        if (owned()) {
          // Opening the details lands on Deny, so a second key press there can never approve.
          if (intent?.owner === owner && document.activeElement === intent.trigger)
            setFocusOnLoad({ owner, action: intent.decision?.action ?? "deny" });
          setState({ owner, code });
        }
      },
      () => {
        if (owned()) setState({ owner, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [approvalId, kind, owner, current, intent, shouldLoad]);
  const ownedState = state?.owner === owner ? state : undefined;
  const code = ownedState && "code" in ownedState ? ownedState.code : undefined;
  const failed = Boolean(ownedState && "failed" in ownedState);
  const requestFromLightCard = (action: ShellApprovalChoice, trigger: HTMLButtonElement) => {
    if (!record || !current() || connectionLost || requested.current === owner) return;
    requested.current = owner;
    if (action === "details") {
      setIntent({ owner, record, trigger });
      return;
    }
    const capturedHistory = readCockpitHistory();
    let claimed = false;
    const claim = () => {
      if (
        claimed ||
        !current() ||
        approvalDecisionKey(committedRecord.current.record) !== approvalDecisionKey(record) ||
        committedRecord.current.connectionLost ||
        capturedHistory !== readCockpitHistory()
      )
        return false;
      claimed = true;
      return true;
    };
    const decision: DecisionIntent =
      action === "approve" || action === "deny" ? { action, claim } : { action: "approve", remember: action, claim };
    setIntent({ owner, record, trigger, decision });
  };
  const hasRecord = Boolean(record);
  useLayoutEffect(() => {
    if (hasRecord && failed) return;
    activeReview.current = undefined;
    returnFocus.current = undefined;
    setReview(undefined);
  }, [hasRecord, failed]);
  const closeReview = (saved: ReloadReview | undefined) => {
    if (!saved || activeReview.current !== saved) return;
    activeReview.current = undefined;
    setReview((value) => (value === saved ? undefined : value));
  };
  const openReview = (trigger: HTMLButtonElement) => {
    if (!failed || !record || !current() || activeReview.current) return;
    const saved = { owner, history: readCockpitHistory(), url: window.location.href, trigger };
    activeReview.current = saved;
    returnFocus.current = saved;
    setReview(saved);
  };
  const reload = (saved: ReloadReview | undefined) => {
    if (hasUnsettledChatContextMutation()) return;
    if (!saved || activeReview.current !== saved || !failed || !record || !currentReview(saved)) return;
    // Consume this exact consent before reload; repeat/stale handlers have no effect.
    activeReview.current = undefined;
    returnFocus.current = undefined;
    setReview((value) => (value === saved ? undefined : value));
    window.location.reload();
  };
  return (
    <div aria-busy={Boolean(record && shouldLoad && !code && !failed)}>
      {!record ? (
        <ApprovalRecordRecovery pending={recordPending} recovery={recovery} />
      ) : (
        <>
          {record.status !== "pending" ? <p role="status">Decision recorded. Check follow-on work below.</p> : null}
          {failed ? (
            <div role="alert" className="min-h-10 space-y-2">
              <p>
                Approval details could not load. Reload the app or inspect the persisted record. No decision was sent by
                this load.
              </p>
              <Button size="sm" onClick={(event) => openReview(event.currentTarget)}>
                Reload app
              </Button>
            </div>
          ) : !code && lightShellCard ? (
            <ChatApprovalPausedFieldset paused={connectionLost}>
              <ShellApprovalCard
                approval={record}
                workspaceId={decisionProps.workspaceId}
                sessionId={decisionProps.onTemporaryGrantResolved ? decisionProps.sessionId : undefined}
                busy={shouldLoad}
                onChoose={requestFromLightCard}
              />
            </ChatApprovalPausedFieldset>
          ) : !code ? (
            <p className="min-h-10">
              {record.status === "pending" ? "Loading approval controls…" : "Loading follow-on work…"}
            </p>
          ) : code.kind === "decision" ? (
            <ChatApprovalPausedFieldset paused={connectionLost}>
              <code.ApprovalDecisionBar
                key={scope}
                {...decisionProps}
                approval={record}
                withholdApprove={
                  decisionProps.withholdApprove ||
                  (record.kind === "video.generate" && !code.approvalTargetLine(record.kind, record.preview))
                }
                dangerReviewShown={
                  decisionProps.inlineDangerReview &&
                  !decisionProps.reviewAgain &&
                  !actionChanged &&
                  showsShellFolder(record)
                }
                deferredIntent={matchingIntent}
                focusAction={
                  decisionProps.focusAction ?? (focusOnLoad?.owner === owner ? focusOnLoad.action : undefined)
                }
              />
              {decisionProps.sessionId ? (
                <code.DeferredOutsideRootWriteGrantOptions
                  key={`folder-${scope}`}
                  approval={record}
                  workspaceId={decisionProps.workspaceId}
                  sessionId={decisionProps.sessionId}
                  onResolved={decisionProps.onResolved}
                />
              ) : null}
            </ChatApprovalPausedFieldset>
          ) : (
            <code.ApprovalSettlement
              key={scope}
              approval={record}
              workspaceId={decisionProps.workspaceId}
              onFollowOnChange={onFollowOnChange}
            />
          )}
        </>
      )}
      <Dialog
        open={Boolean(review && failed && record && currentReview(review))}
        onOpenChange={(open) => {
          if (!open) closeReview(review);
        }}
        title="Reload app?"
        description="Reloading keeps the recorded conversation and approval. Unsent question answers and unsaved edits may be lost. Reloading does not submit an answer or an approval decision."
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (review && activeReview.current === review && currentReview(review))
            cancelButton.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const saved = returnFocus.current;
          returnFocus.current = undefined;
          if (
            saved &&
            currentReview(saved) &&
            saved.trigger.isConnected &&
            (document.activeElement === document.body || document.activeElement === saved.trigger)
          )
            saved.trigger.focus({ preventScroll: true });
        }}
      >
        <div className="flex justify-end gap-2">
          <Button ref={cancelButton} onClick={() => closeReview(review)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={hasUnsettledChatContextMutation() || !review || !currentReview(review)}
            title={hasUnsettledChatContextMutation() ? CHAT_CONTEXT_RELOAD_NOTE : undefined}
            onClick={() => reload(review)}
          >
            Reload app
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
