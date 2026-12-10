import type { ChatTurnLifecycleStatus } from "@goatcitadel/contracts";
import { VOICE_TALK_APPROVAL_NOTICE, type VoiceTalkTurnOutcome } from "./voice-talk-loop";
import { speakableText } from "./voice-talk-speech";

/** How long Chat has to show the spoken message as a turn after the send was accepted. */
export const VOICE_TALK_SEND_TIMEOUT_MS = 20_000;
/** How long a turn Chat already shows as complete may take to receive its reply text before Talk stays quiet. */
export const VOICE_TALK_REPLY_GRACE_MS = 5_000;
export const VOICE_TALK_ANSWER_NOTICE = "This needs your answer in Chat.";
const FAILED_NOTICE = "That message failed. The details are in Chat.";
const NOT_SENT = "Chat didn't send what you said. Check Chat for the reason.";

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

const NEVER: Promise<never> = new Promise<never>(() => undefined);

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
   * Settles with the next decisive state of `turnId`, skipping states in `skip`. `sendFailed` rejects when Chat's
   * send fails, which ends the wait even through approval pauses.
   */
  const settle = (
    turnId: string,
    signal: AbortSignal,
    skip: ReadonlySet<ChatTurnLifecycleStatus>,
    sendFailed: Promise<never>,
  ): Promise<VoiceTalkTurnOutcome> => {
    const next = new Promise<VoiceTalkTurnOutcome>((resolve, reject) => {
      let replyGrace: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: VoiceTalkTurnOutcome) => {
        clearTimeout(replyGrace);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        clearTimeout(replyGrace);
        waiters.delete(waiter);
        reject(abortError());
      };
      const waiter: Waiter = (turn) => {
        if (turn.turnId !== turnId || skip.has(turn.status)) return false;
        // Chat can mark a turn complete just before its reply text lands. Wait a little for the text, and stay
        // quiet if none comes.
        if ((turn.status === "completed" || turn.status === "partial") && !turn.replyText?.trim()) {
          replyGrace ??= setTimeout(() => {
            waiters.delete(waiter);
            finish({ kind: "reply", text: "" });
          }, VOICE_TALK_REPLY_GRACE_MS);
          return false;
        }
        const outcome = decide(turn, signal, sendFailed);
        if (!outcome) return false;
        finish(outcome);
        return true;
      };
      if (signal.aborted) return reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      if (!(latest && waiter(latest))) waiters.add(waiter);
    });
    return Promise.race([next, sendFailed]);
  };

  const pause = (
    turn: VoiceTalkObservedTurn,
    signal: AbortSignal,
    notice: string,
    sendFailed: Promise<never>,
  ): VoiceTalkTurnOutcome => {
    const resolved = settle(turn.turnId, signal, new Set([turn.status]), sendFailed);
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
    const before = latest?.turnId;
    let turnId: string | undefined;
    const arrived = new Promise<string>((resolve) => {
      const waiter: Waiter = (turn) => {
        if (turn.turnId === before || !sameWords(turn.userText, text)) return false;
        resolve(turn.turnId);
        return true;
      };
      if (latest && waiter(latest)) return;
      waiters.add(waiter);
      signal.addEventListener("abort", () => waiters.delete(waiter), { once: true });
    }).then((id) => {
      turnId = id;
      onArrived?.(id);
      return id;
    });
    if (signal.aborted) throw abortError();
    // An approval-gated turn keeps Chat's send open until the operator decides, so the turn is followed while the
    // send is still running; a send that fails at any point still ends this wait.
    const sending = send(text);
    const sendFailed = sending.then(
      () => NEVER,
      (error: unknown) => Promise.reject(error),
    );
    sendFailed.catch(() => undefined);
    await Promise.race([sending, arrived]);
    if (signal.aborted) throw abortError();
    if (!turnId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(NOT_SENT)), VOICE_TALK_SEND_TIMEOUT_MS);
      });
      const aborted = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(abortError()), { once: true });
      });
      // Settles after the race when the loop is stopped later; that rejection has no reader.
      aborted.catch(() => undefined);
      try {
        await Promise.race([arrived, timeout, aborted]);
      } finally {
        clearTimeout(timer);
      }
    }
    return await settle(turnId as string, signal, new Set(), sendFailed);
  };

  return { observe, sendTurn };
}
