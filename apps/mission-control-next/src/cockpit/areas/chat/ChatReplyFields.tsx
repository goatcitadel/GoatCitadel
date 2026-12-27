import { useQuery } from "@tanstack/react-query";
import {
  WORK_PASSPORT_BACK_UP_FACTS,
  WORK_PASSPORT_SENSITIVE_DOMAINS,
  type WorkPassportDomain,
  type WorkPassportRecord,
} from "@goatcitadel/contracts";
import { fetchChatTurnWorkPassport } from "@goatcitadel/mission-control-shared/api/work-passport";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { WORK_FIELDS } from "../settings/work-fields";

const IN_ONE_SENTENCE = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
const inWords = (field: WorkPassportDomain) => WORK_FIELDS[field].toLowerCase();

/**
 * Says when the message behind a reply was outside the fields chosen in "Your work", and what the model was asked to
 * do about it. Without chosen fields there is nothing to compare with, so nothing shows.
 */
export function ChatReplyFields({
  sessionId,
  turnId,
  workspaceId,
}: {
  sessionId: string;
  turnId: string;
  workspaceId: string;
}) {
  const { data } = useQuery({
    queryKey: ["chat", "reply-fields", workspaceId, sessionId, turnId],
    queryFn: () => fetchChatTurnWorkPassport(sessionId, turnId, workspaceId),
    // It is recorded when the message is sent and never changes.
    staleTime: Infinity,
    // An extra: when it can't be read, the rest of the reply's details still stand on their own.
    retry: false,
  });
  const recorded = data?.workPassport;
  const outside = recorded ? fieldsOutside(recorded) : [];
  if (!recorded || outside.length === 0) return null;
  const { boundary, review, evidenceRequirements } = recorded;
  // The advice can come from one of the person's own fields too, and there they are the one who knows it.
  const needsCare =
    review.posture === "domain_expert_required"
      ? outside.filter((field) => WORK_PASSPORT_SENSITIVE_DOMAINS.has(field))
      : [];
  return (
    <section aria-label="Your fields" className="space-y-1 border-t border-line-subtle pt-3 text-sm">
      <h3 className="font-medium text-fg">Your fields</h3>
      <p className="text-fg-secondary">
        {boundary === "mixed" ? "Partly outside" : "Outside"} your usual fields:{" "}
        {IN_ONE_SENTENCE.format(outside.map(inWords))}. The model was asked to{" "}
        {evidenceRequirements.includes(WORK_PASSPORT_BACK_UP_FACTS) ? "back up important facts and to " : null}say what
        it isn't sure of.
        {needsCare.length
          ? ` Have ${IN_ONE_SENTENCE.format(needsCare.map((field) => `someone who works in ${inWords(field)}`))} check the reply before you act on it.`
          : null}
      </p>
      <NativeOwnerLink scope={["reply-fields", sessionId, turnId]} href="/settings/general#your-work">
        Change your fields
      </NativeOwnerLink>
    </section>
  );
}

function fieldsOutside({ boundary, baseline, taskSignals }: WorkPassportRecord): WorkPassportDomain[] {
  if (boundary !== "cross_domain" && boundary !== "mixed") return [];
  return taskSignals.map(({ domain }) => domain).filter((domain) => !baseline.primaryDomains.includes(domain));
}
