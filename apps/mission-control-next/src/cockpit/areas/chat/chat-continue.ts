import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { FINISH_WHAT_IS_MISSING } from "@goatcitadel/contracts/chat-continue-message";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { openThings, thingName } from "./chat-finished-work";
import { composerSendBlock } from "./composer-send-block";

/** The follow-up Continue sends. It is an ordinary user message, so the usual governance applies. */
export const CONTINUE_MESSAGE = "Continue from where you stopped.";

const CONTINUE_ENDING = `\n\n${CONTINUE_MESSAGE}`;

/** The Gateway knows a coding run on a local model by the words of its request, so the follow-up repeats them. */
export const continueMessage = (turn: ChatThreadTurnRecord): string => {
  const missing = openThings(turn).map(thingName);
  if (missing.length)
    return `${FINISH_WHAT_IS_MISSING}${missing.length > 1 ? `\n\n- ${missing.join("\n- ")}` : ` ${missing[0]}`}`;
  if (!turn.trace.routing?.codingRun) return CONTINUE_MESSAGE;
  const request = turn.userMessage.content;
  return request.endsWith(CONTINUE_ENDING) ? request : `${request}${CONTINUE_ENDING}`;
};

export type ContinueProps = Pick<
  MissionThreadedActiveSessionSurfaceProps,
  | "draft"
  | "canSend"
  | "sending"
  | "hasActiveStream"
  | "historicalReadOnly"
  | "sessionControlBanner"
  | "pendingApproval"
  | "pendingUserInput"
  | "pendingAttachments"
  | "runVariablePanel"
  | "composerPalette"
  | "routeBoundaryAckRequired"
  | "routeBoundaryAcknowledged"
  | "selectedSessionId"
  | "profileDependentAdmissionBlockReason"
  | "routePreflight"
  | "routePreflightError"
  | "routePreflightLoading"
  | "providerOptions"
  | "selectedProviderId"
  | "selectedModel"
  | "commandSuggestions"
>;

/** Why a reply that was still getting somewhere ended early: the user's own limit, or a full model context. */
export const replyStopReason = ({ trace: { status, failure } }: ChatThreadTurnRecord): string | undefined =>
  status === "partial" && failure?.replyStop ? failure.message : undefined;

/**
 * Continue is offered only on the latest turn, when it ended early or left something open, with some text kept, nothing
 * is running, the composer is empty (so no draft is replaced) and the composer would accept a send right now. What a
 * rule or the user stopped would only be stopped again.
 */
export function canContinueTurn(turn: ChatThreadTurnRecord, isLatest: boolean, props: ContinueProps): boolean {
  const endedEarly = turn.trace.status === "cancelled" || replyStopReason(turn) !== undefined;
  if (!isLatest || !turn.assistantMessage?.content?.trim()) return false;
  if (!endedEarly && !openThings(turn).length) return false;
  if (props.sending || props.hasActiveStream) return false;
  if (props.draft?.trim() || props.pendingAttachments?.length) return false;
  return composerSendBlock(withComposerDefaults(props, true)) === null;
}

/** Once the continuation sits in the composer: send, wait for the route check, or leave it there for the user. */
export function continueSendDecision(props: ContinueProps): "send" | "leave" {
  const block = composerSendBlock(withComposerDefaults(props, props.canSend));
  return block === null || block.kind === "route-checking" ? "send" : "leave";
}

function withComposerDefaults(props: ContinueProps, canSend: boolean) {
  return {
    ...props,
    draft: CONTINUE_MESSAGE,
    canSend,
    pendingAttachments: props.pendingAttachments ?? [],
    commandSuggestions: props.commandSuggestions ?? [],
  };
}
