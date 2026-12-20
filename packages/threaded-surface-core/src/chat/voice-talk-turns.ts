import type { ChatTurnLifecycleStatus } from "@goatcitadel/contracts";
import { VOICE_TALK_APPROVAL_NOTICE, type VoiceTalkTurnOutcome } from "./voice-talk-loop";
import { speakableText } from "./voice-talk-speech";

/** How long Chat has to show a turn once Talk starts sending the spoken message. */
export const VOICE_TALK_SEND_TIMEOUT_MS = 20_000;
/** How long a turn Chat already shows as complete may take to receive its reply text before Talk stays quiet. */
export const VOICE_TALK_REPLY_GRACE_MS = 5_000;
export const VOICE_TALK_ANSWER_NOTICE = "This needs your answer in Chat.";
const FAILED_NOTICE = "That message failed. The details are in Chat.";
const UNCONFIRMED = "Chat hasn't confirmed your message. Check the queue and conversation before trying again.";

/** The newest turn of the open conversation, as the thread shows it. */
export interface VoiceTalkObservedTurn {
  turnId: string;
  status: ChatTurnLifecycleStatus;
  userText?: string;
  replyText?: string;
}

type Waiter = (turn: VoiceTalkObservedTurn) => boolean;

function abortError(): Error {
  const error = new Error("Talking stopped.");
  error.name = "AbortError";
  return error;
}

const NEW_MESSAGE_MARKER = "\n[New message]\n";

/** With conversation context selected, Chat stores the message after a context block; only the message is compared. */
function sentMessage(userText: string): string {
  const marker = userText.lastIndexOf(NEW_MESSAGE_MARKER);
  return userText.startsWith("[Selected conversation context]") && marker >= 0
    ? userText.slice(marker + NEW_MESSAGE_MARKER.length)
    : userText;
}

function sameWords(a: string | undefined, b: string): boolean {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  return a !== undefined && normalize(sentMessage(a)) === normalize(b);
}

/** Follows the Chat thread so the talk loop learns how the turn it sent ends. */
export function createVoiceTalkTurnWatcher() {
  let latest: VoiceTalkObservedTurn | null = null;
  const waiters = new Set<Waiter>();

  const observe = (turn: VoiceTalkObservedTurn | null) => {
    latest = turn;
    if (!turn) return;
    for (const waiter of [...waiters]) if (waiter(turn)) waiters.delete(waiter);
  };

  /**
   * Settles with the next decisive state of `turnId`, ignoring the pause that started this wait. `sendFailed` rejects when Chat's
   * send fails, which ends the wait even through approval pauses.
   */
  const settle = async (
    turnId: string,
    signal: AbortSignal,
    sendFailed: Promise<never>,
    initialPause?: ChatTurnLifecycleStatus,
  ): Promise<VoiceTalkTurnOutcome> => {
    let pauseToSkip = initialPause;
    let cleanup: (() => void) | undefined;
    const next = new Promise<VoiceTalkTurnOutcome>((resolve, reject) => {
      let replyGrace: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => reject(abortError());
      const waiter: Waiter = (turn) => {
        if (turn.turnId !== turnId || turn.status === pauseToSkip) return false;
        pauseToSkip = undefined;
        // Chat can mark a turn complete just before its reply text lands. Wait a little for the text, and stay
        // quiet if none comes.
        if ((turn.status === "completed" || turn.status === "partial") && !turn.replyText?.trim()) {
          replyGrace ??= setTimeout(() => {
            waiters.delete(waiter);
            resolve({ kind: "reply", text: "" });
          }, VOICE_TALK_REPLY_GRACE_MS);
          return false;
        }
        const outcome = decide(turn, signal, sendFailed);
        if (!outcome) return false;
        resolve(outcome);
        return true;
      };
      cleanup = () => {
        clearTimeout(replyGrace);
        waiters.delete(waiter);
        signal.removeEventListener("abort", onAbort);
      };
      if (signal.aborted) return reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      if (!(latest && waiter(latest))) waiters.add(waiter);
    });
    try {
      return await Promise.race([next, sendFailed]);
    } finally {
      cleanup?.();
    }
  };

  const pause = (
    turn: VoiceTalkObservedTurn,
    signal: AbortSignal,
    notice: string,
    sendFailed: Promise<never>,
  ): VoiceTalkTurnOutcome => {
    const resolved = settle(turn.turnId, signal, sendFailed, turn.status);
    // A stop while paused is reported through the loop's own abort, never as an unhandled rejection.
    resolved.catch(() => undefined);
    return { kind: "approval", notice, resolved };
  };

  const decide = (
    turn: VoiceTalkObservedTurn,
    signal: AbortSignal,
    sendFailed: Promise<never>,
  ): VoiceTalkTurnOutcome | undefined => {
    switch (turn.status) {
      case "completed":
      case "partial":
        return { kind: "reply", text: speakableText(turn.replyText ?? "") };
      case "failed":
        return { kind: "reply", text: FAILED_NOTICE };
      case "cancelled":
        return { kind: "reply", text: "" };
      case "waiting_for_approval":
        return pause(turn, signal, VOICE_TALK_APPROVAL_NOTICE, sendFailed);
      case "waiting_for_user_input":
        return pause(turn, signal, VOICE_TALK_ANSWER_NOTICE, sendFailed);
      default:
        return undefined;
    }
  };

  const sendTurn = async (
    send: (text: string) => Promise<void>,
    text: string,
    signal: AbortSignal,
    /** Called once, when the spoken turn first shows in the open conversation. */
    onArrived?: (turnId: string) => void,
  ): Promise<VoiceTalkTurnOutcome> => {
    if (signal.aborted) throw abortError();
    const before = latest?.turnId;
    let waiter: Waiter | undefined;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrived = new Promise<string>((resolve, reject) => {
      waiter = (turn) => {
        if (turn.turnId === before || !sameWords(turn.userText, text)) return false;
        resolve(turn.turnId);
        return true;
      };
      onAbort = () => reject(abortError());
      waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => reject(new Error(UNCONFIRMED)), VOICE_TALK_SEND_TIMEOUT_MS);
    });

    let turnId: string;
    let sendFailed: Promise<never>;
    try {
      // A turn may appear before the send completes, including when its approval is still pending.
      // A successful send is not evidence of arrival. A failed send ends either wait.
      sendFailed = new Promise<never>((_resolve, reject) => {
        void send(text).catch(reject);
      });
      turnId = await Promise.race([arrived, sendFailed]);
    } finally {
      if (waiter) waiters.delete(waiter);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
    if (signal.aborted) throw abortError();
    onArrived?.(turnId);
    return await settle(turnId, signal, sendFailed);
  };

  return { observe, sendTurn };
}
