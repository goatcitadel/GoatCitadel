import type { ChatTurnLifecycleStatus } from "@goatcitadel/contracts";
import { VOICE_TALK_APPROVAL_NOTICE, type VoiceTalkTurnOutcome } from "./voice-talk-loop";
import { speakableText } from "./voice-talk-speech";

/** How long Chat has to show the spoken message as a turn after the send was accepted. */
export const VOICE_TALK_SEND_TIMEOUT_MS = 20_000;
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

/** Follows the Chat thread so the talk loop learns how the turn it sent ends. */
export function createVoiceTalkTurnWatcher() {
  let latest: VoiceTalkObservedTurn | null = null;
  const waiters = new Set<Waiter>();

  const observe = (turn: VoiceTalkObservedTurn | null) => {
    latest = turn;
    if (!turn) return;
    for (const waiter of [...waiters]) if (waiter(turn)) waiters.delete(waiter);
  };

  /** Settles with the next decisive state of `turnId`, skipping states in `skip`. */
  const settle = (
    turnId: string,
    signal: AbortSignal,
    skip: ReadonlySet<ChatTurnLifecycleStatus>,
  ): Promise<VoiceTalkTurnOutcome> =>
    new Promise<VoiceTalkTurnOutcome>((resolve, reject) => {
      const onAbort = () => {
        waiters.delete(waiter);
        reject(abortError());
      };
      const waiter: Waiter = (turn) => {
        if (turn.turnId !== turnId || skip.has(turn.status)) return false;
        const outcome = decide(turn, signal);
        if (!outcome) return false;
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
        return true;
      };
      if (signal.aborted) return reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      if (!(latest && waiter(latest))) waiters.add(waiter);
    });

  const pause = (turn: VoiceTalkObservedTurn, signal: AbortSignal, notice: string): VoiceTalkTurnOutcome => {
    const resolved = settle(turn.turnId, signal, new Set([turn.status]));
    // A stop while paused is reported through the loop's own abort, never as an unhandled rejection.
    resolved.catch(() => undefined);
    return { kind: "approval", notice, resolved };
  };

  const decide = (turn: VoiceTalkObservedTurn, signal: AbortSignal): VoiceTalkTurnOutcome | undefined => {
    switch (turn.status) {
      case "completed":
      case "partial":
        return { kind: "reply", text: speakableText(turn.replyText ?? "") };
      case "failed":
        return { kind: "reply", text: FAILED_NOTICE };
      case "cancelled":
        return { kind: "reply", text: "" };
      case "waiting_for_approval":
        return pause(turn, signal, VOICE_TALK_APPROVAL_NOTICE);
      case "waiting_for_user_input":
        return pause(turn, signal, VOICE_TALK_ANSWER_NOTICE);
      default:
        return undefined;
    }
  };

  const sendTurn = async (
    send: (text: string) => Promise<void>,
    text: string,
    signal: AbortSignal,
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
    }).then((id) => (turnId = id));
    if (signal.aborted) throw abortError();
    // An approval-gated turn keeps Chat's send open until the operator decides, so the turn is followed while the
    // send is still running; a send that fails at any point still ends this wait.
    const sending = send(text);
    const sendFailed = sending.then(
      () => new Promise<never>(() => undefined),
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
    return await Promise.race([settle(turnId as string, signal, new Set()), sendFailed]);
  };

  return { observe, sendTurn };
}
