import type { ChatThreadTurnRecord, ChatTurnFailureClass } from "@goatcitadel/contracts";
import { CircleAlert, TriangleAlert } from "lucide-react";
import { Button } from "../../ui/Button";
import { useProviderLabelLookup } from "../../data/use-model-label";
import { SAFETY_RULES_HREF } from "../capabilities/tools/tool-links";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { ChatTurnNote } from "./ChatTurnNote";
import { presentFailureClass } from "./chat-optional-vocabulary";
import { recoveryHint, shownFailureClass } from "./chat-turn-recovery-hint";

const MODEL_SETTINGS_HREF = "/settings/models#providers";
const DAILY_SPENDING_LIMIT_HREF = "/settings/safety#daily-spending-limit";

/** A headline per failure kind, so the card says what went wrong before it says what to do. */
const FAILURE_TITLES: Partial<Record<ChatTurnFailureClass, string>> = {
  provider_rate_limited: "The model provider is limiting requests",
  context_too_long: "This conversation is too long for the model",
  provider_billing: "The model provider turned this request down",
  auth_required: "The model provider needs you to sign in again",
  provider_timeout: "The model took too long to answer",
  network_interrupted: "The connection dropped",
  interrupted_by_restart: "GoatCitadel restarted during this answer",
  tool_blocked: "A tool was blocked",
  tool_failed: "A tool couldn’t finish",
  tool_loop_guard: "This answer hit a limit",
  global_circuit_breaker: "This answer hit a limit",
  tool_run_budget_exceeded: "This answer hit a limit",
  turn_budget_exceeded: "This answer hit a limit",
  budget_exceeded: "Your daily spending limit stopped this answer",
  skill_security_blocked: "A security check stopped this answer",
  guidance_security_blocked: "A security check stopped this answer",
  approval_required: "This answer is waiting for approval",
};

/** Failure kinds whose fix lives with the provider account, so the card links to where providers are set up. */
const PROVIDER_ACCOUNT_FAILURES = new Set<ChatTurnFailureClass>(["auth_required", "provider_billing"]);

/** Failure kinds where the provider itself did not answer, so the card names it when the turn recorded which one. */
const PROVIDER_REACH_FAILURES = new Set<ChatTurnFailureClass>(["network_interrupted", "provider_timeout"]);

/**
 * The words for a failure to reach the provider. The Cockpit cannot tell a provider that dropped from another
 * network error the Gateway classed the same way, so a drop is worded as "couldn't reach", not as the provider's fault.
 * The recovery sentence is the hint the card was given, since only the caller knows whether the turn can be resent.
 */
function describeReachFailure(failureClass: ChatTurnFailureClass | undefined, label: string | undefined, hint: string) {
  const name = label ?? "the model provider";
  const lead = label ?? "The model provider";
  return failureClass === "provider_timeout"
    ? { title: `${lead} took too long to answer`, body: `${lead} did not answer in time. ${hint}` }
    : { title: `Couldn't reach ${name}`, body: `The connection to ${name} dropped before it answered. ${hint}` };
}

/**
 * The card under a failed or partial answer: what went wrong, what to do next, and the one action that fixes it when
 * the fix is not a retry (Retry stays with the turn's own actions below). A partial answer keeps the softer heading.
 */
export function ChatTurnFailureCard({
  failed,
  answered,
  failureClass,
  hint,
  providerId,
  onNewConversation,
}: {
  failed: boolean;
  /** The turn recorded an answer; a failed one then explains itself, so an unnamed failure needs no heading. */
  answered: boolean;
  failureClass?: ChatTurnFailureClass;
  /** What to do next, already fitted to whether this turn can be resent. */
  hint: string;
  /** The provider the turn was routed to, so a failure to reach it can name it. */
  providerId?: string;
  onNewConversation?: () => void;
}) {
  const providerLabel = useProviderLabelLookup(Boolean(providerId));
  const known = failureClass && failureClass !== "unknown" ? failureClass : undefined;
  const reach = Boolean(known && providerId && PROVIDER_REACH_FAILURES.has(known));
  const reachWords = describeReachFailure(known, providerLabel(providerId), hint);
  const title =
    reach && failed
      ? reachWords.title
      : !failed
        ? "This answer may be incomplete"
        : ((known && FAILURE_TITLES[known]) ?? (answered ? null : "This response failed"));
  // A partial answer's heading does not name the cause, so the cause goes in the sentence instead.
  const cause = !failed && known ? `Cause: ${presentFailureClass(known)}. ` : "";
  const body = reach && failed ? reachWords.body : `${cause}${hint}`;
  return (
    <ChatTurnNote
      label="Response recovery"
      icon={failed ? CircleAlert : TriangleAlert}
      tone={failed ? "failed" : "waiting"}
      failureClass={known}
    >
      {title ? <p className="font-medium text-fg">{title}</p> : null}
      <p>{body}</p>
      {known && (PROVIDER_ACCOUNT_FAILURES.has(known) || (reach && failed)) ? (
        <NativeOwnerLink href={MODEL_SETTINGS_HREF} scope="chat-turn-failure" className="text-sm">
          Open model providers
        </NativeOwnerLink>
      ) : null}
      {known === "tool_blocked" ? (
        <NativeOwnerLink href={SAFETY_RULES_HREF} scope="chat-turn-failure" className="text-sm">
          Open tool rules
        </NativeOwnerLink>
      ) : null}
      {known === "budget_exceeded" ? (
        <NativeOwnerLink href={DAILY_SPENDING_LIMIT_HREF} scope="chat-turn-failure" className="text-sm">
          Change limit
        </NativeOwnerLink>
      ) : null}
      {known === "context_too_long" && onNewConversation ? (
        <Button size="sm" onClick={onNewConversation}>
          Start a new conversation
        </Button>
      ) : null}
    </ChatTurnNote>
  );
}

/** The card for one turn. The hint's words load with the card, not with the Chat page. */
export function ChatTurnFailure({
  turn,
  resendable,
  ...card
}: Pick<Parameters<typeof ChatTurnFailureCard>[0], "failed" | "answered" | "onNewConversation"> & {
  turn: ChatThreadTurnRecord;
  resendable: boolean;
}) {
  return (
    <ChatTurnFailureCard
      {...card}
      failureClass={shownFailureClass(turn)}
      hint={recoveryHint(turn, resendable)}
      providerId={turn.trace.routing?.effectiveProviderId}
    />
  );
}
