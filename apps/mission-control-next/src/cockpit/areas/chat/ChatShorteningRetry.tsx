import { useSyncExternalStore } from "react";
import type { ApprovalRequest, ChatCompactionAttemptOutcome, ChatContextCompactionPause } from "@goatcitadel/contracts";
import { fetchApproval } from "@goatcitadel/mission-control-shared/api/approvals";
import {
  COMPACTION_RECOVERY_MIN_SECONDS,
  repairCompactionRecord,
  requestCompactionRecoveryApproval,
  startCompactionRecovery,
} from "@goatcitadel/mission-control-shared/api/chat-compaction-recovery";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { approvalExpiredUnresolved } from "../inbox/approval-settlement";
import { SettingsApprovalDialog } from "../settings/SettingsApprovalDialog";

const CHECK_MS = 2_000;
const RAN_OUT = "The approval ran out, so shortening stays paused. Ask again to get a new one.";
const PAUSED_BECAUSE: Partial<Record<ChatCompactionAttemptOutcome, string>> = {
  no_progress: "because the last attempts made no usable summary of the older messages",
  fallback: "because the last attempts made only a rough summary of the older messages",
  ineffective: "because the last attempts freed too little space",
  // What a repaired record starts from.
  unverified: "until you allow another try",
};

// The pause each approved try was started from, so that a pause after it can say what became of the try.
const startedTries = new Map<string, ChatContextCompactionPause>();

export function describePause(sessionId: string, pause: ChatContextCompactionPause | undefined): string {
  if (pause?.actionKind === "repair") {
    return (
      "Shortening is paused here because GoatCitadel's record of earlier shortening is damaged. Trying again takes " +
      "two approvals: one sets that record aside, the other allows the try."
    );
  }
  const because = (pause && PAUSED_BECAUSE[pause.lastOutcome]) ?? "because earlier attempts didn't help";
  return `${pause ? describeTry(sessionId, pause) : ""}Shortening is paused here ${because}.`;
}

/** What became of the try that was approved here, if this pause is the one right after it. */
function describeTry(sessionId: string, pause: ChatContextCompactionPause): string {
  const tried = startedTries.get(sessionId);
  // Answers that used other tools are counted, and paused, on their own.
  if (tried?.dimensionHash !== pause.dimensionHash) return "";
  if (pause.breakerRevision === tried.breakerRevision) return "The approved try ran out before a message used it. ";
  // A try without a usable summary moves the pause on by one. One that freed too little moves it on by two, when the
  // message after it shows that. A record that was damaged and set aside also moves it by two, and is "unverified".
  const moved = pause.breakerRevision - tried.breakerRevision;
  const failed = moved === 1 || (moved === 2 && pause.lastOutcome !== "unverified");
  return failed ? "The try you approved didn't help. " : "";
}

interface WaitingApproval {
  approval: ApprovalRequest;
  /** Reads the decision at once instead of at the next check. */
  lookNow: () => void;
}

// One per conversation and shared: the line above the message box, Chat details and a return to the conversation all
// show the approval that was asked for, so none of them asks for a second one.
const waitingApprovals = new Map<string, WaitingApproval>();
const waitingListeners = new Set<() => void>();
// The approvals this page went on with, so that one it could not use isn't tried again by itself.
const takenUp = new Set<string>();

function subscribeWaiting(listener: () => void) {
  waitingListeners.add(listener);
  return () => void waitingListeners.delete(listener);
}

function setWaiting(sessionId: string, waiting: WaitingApproval | undefined) {
  if (waiting) waitingApprovals.set(sessionId, waiting);
  else waitingApprovals.delete(sessionId);
  for (const listener of waitingListeners) listener();
}

/** True once for an approval that was asked for before this page was loaded, or in another window: go on with it. */
export function takeUpApproval({ approvalId }: ChatContextCompactionPause): boolean {
  if (!approvalId || takenUp.has(approvalId)) return false;
  takenUp.add(approvalId);
  return true;
}

/** Asks for the approval, or goes on with the one already asked for, waits for the decision, and starts the try. */
async function startApproved(sessionId: string, pause: ChatContextCompactionPause) {
  const approval = pause.approvalId
    ? await fetchApproval(pause.approvalId)
    : (await requestCompactionRecoveryApproval(sessionId, pause)).approval;
  takenUp.add(approval.approvalId);
  const decided =
    approval.status === "pending" ? await waitForDecision(sessionId, approval, Boolean(pause.approvalId)) : approval;
  if (decided.status === "pending" || approvalExpiredUnresolved(decided)) throw new Error(RAN_OUT);
  if (decided.status !== "approved") throw new Error("The new try was denied, so shortening stays paused.");
  // The try ends with its approval, so one that was approved in the last moments is over before a message is written.
  if (!(lifetime(decided, decided.resolvedAt) >= COMPACTION_RECOVERY_MIN_SECONDS * 1_000)) throw new Error(RAN_OUT);
  let approvedReason: string | undefined;
  if (pause.approvalId) {
    const { payload } = decided;
    if (
      decided.approvalId !== pause.approvalId ||
      decided.kind !== "chat_compaction_breaker_recovery" ||
      decided.linkage?.sessionId !== sessionId ||
      payload.sessionId !== sessionId ||
      payload.dimensionHash !== pause.dimensionHash ||
      payload.actionKind !== pause.actionKind ||
      payload.expectedBreakerRevision !== pause.breakerRevision ||
      typeof payload.reason !== "string" ||
      !payload.reason.trim()
    ) {
      throw new Error("This approval does not match the paused shortening. Ask for a new one.");
    }
    approvedReason = payload.reason;
  }
  const action = await startCompactionRecovery(sessionId, pause, decided.approvalId, approvedReason);
  if (action.status !== "pending") throw new Error("GoatCitadel refused the new try, so shortening stays paused.");
  return action;
}

/**
 * Another try at paused shortening: it starts by itself once the approval it needs is given. Returns until when it waits
 * for a message.
 */
export async function retryShortening(sessionId: string, pause: ChatContextCompactionPause): Promise<string> {
  const action = await startApproved(sessionId, pause);
  if (pause.actionKind === "force") {
    startedTries.set(sessionId, pause);
    return action.expiresAt;
  }
  const { breaker } = await repairCompactionRecord(sessionId, action.actionId);
  return await retryShortening(sessionId, {
    ...pause,
    actionKind: "force",
    breakerRevision: breaker.revision,
    approvalId: undefined,
  });
}

/** How long an approval lasts from one of its own times on. All are the Gateway's; this computer's clock may differ. */
function lifetime(approval: ApprovalRequest, from: string | undefined): number {
  return Date.parse(approval.expiresAt ?? "") - Date.parse(from ?? "");
}

/**
 * It can also be decided in Inbox or on another device, so the record is read until it is decided. The Gateway decides an
 * approval that ran out too. Should it not get to that, the wait ends after the approval's own time.
 */
async function waitForDecision(sessionId: string, asked: ApprovalRequest, adopted: boolean): Promise<ApprovalRequest> {
  const fullLifetime = lifetime(asked, asked.createdAt);
  const observedAt = Date.parse(asked.observedAt ?? "");
  const now = Number.isFinite(observedAt) ? observedAt : Date.now();
  const remaining = adopted ? Math.min(fullLifetime, Date.parse(asked.expiresAt ?? "") - now) : fullLifetime;
  if (!(remaining > 0)) return asked;
  const deadline = performance.now() + remaining;
  let lookNow = () => {};
  setWaiting(sessionId, { approval: asked, lookNow: () => lookNow() });
  try {
    for (;;) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, Math.min(CHECK_MS, Math.max(0, deadline - performance.now())));
        lookNow = () => {
          window.clearTimeout(timer);
          resolve();
        };
      });
      const record = await fetchApproval(asked.approvalId, { workspaceId: asked.linkage?.workspaceId }).catch(
        () => asked,
      );
      if (record.status !== "pending" || performance.now() >= deadline) return record;
    }
  } finally {
    setWaiting(sessionId, undefined);
  }
}

/** The approval a conversation's new try is waiting for, or null. It opens by itself only where it was asked for. */
export function useShorteningApproval(sessionId: string | undefined, askedHere: boolean) {
  const waiting = useSyncExternalStore(subscribeWaiting, () => waitingApprovals.get(sessionId ?? ""));
  if (!waiting) return null;
  const { approvalId, linkage } = waiting.approval;
  return (
    <SettingsApprovalDialog
      key={approvalId}
      approvalId={approvalId}
      workspaceId={linkage?.workspaceId}
      title="Try shortening this conversation again?"
      opensItself={askedHere}
      loadFailureHint={
        <NativeOwnerLink
          href={`/inbox?approvalId=${encodeURIComponent(approvalId)}`}
          scope={approvalId}
          className="underline"
        >
          Decide it in Inbox
        </NativeOwnerLink>
      }
      onResolved={waiting.lookNow}
    />
  );
}

export function __resetShorteningTriesForTests() {
  startedTries.clear();
  waitingApprovals.clear();
  takenUp.clear();
}
