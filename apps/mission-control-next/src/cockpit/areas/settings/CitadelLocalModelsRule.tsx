import { useEffect, useRef, useState } from "react";
import { evaluateWards, type CitadelWard } from "@goatcitadel/contracts";
import { addCitadelWard } from "@goatcitadel/mission-control-shared/api/client";
import { CITADEL_PAGE_LABELS } from "../../../app/route-model";
import { useCitadelAccessReview } from "../../../features/native-routes/library/useCitadelAccessReview";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";

/** Every chat asks for `model.chat.<provider>` before it calls a model, so this pattern covers all of them. */
const LOCAL_CHATS_RULE = {
  name: "Keep chats on this computer",
  actionPattern: "model.chat.*",
  effect: "route_local",
} as const satisfies CitadelWard;

/** What the rule doesn't reach. Said beside every promise about where chats run. */
const NOT_COVERED = "Making images and videos isn't covered, and neither is memory maintenance on a cloud model.";

/** Stands for any chat model. A rule that names one provider doesn't match it. */
const ANY_CHAT_MODEL = "model.chat.(any)";

/** What the rules do to chats with any model. Chats only follow these two effects. */
function ruleForEveryChat(wards: CitadelWard[]) {
  return evaluateWards(
    wards.filter(({ effect }) => effect === "deny" || effect === "route_local"),
    ANY_CHAT_MODEL,
  );
}

/**
 * A Citadel's "Local models only" is a saved wish. This says whether a rule enforces it, and offers the rule if not.
 * `onRulesChanged` runs when the button brought newer rules than the ones the page was opened with.
 */
export function CitadelLocalModelsRule(props: { citadelId: string; onRulesChanged?: () => void }) {
  const { citadelId, onRulesChanged } = props;
  const access = useCitadelAccessReview(citadelId);
  const { snapshot, error, reviewRequired } = access;
  const [pressed, setPressed] = useState(false);
  const inPlaceOfButton = useRef<HTMLParagraphElement>(null);
  const shownRevision = useRef<string>(undefined);
  const structure = snapshot?.structure;
  const revision = snapshot?.revision;
  const rule = snapshot ? ruleForEveryChat(snapshot.wards) : null;
  const unconfirmed = access.attempt.phase === "uncertain";
  const unread = Boolean(error) && !unconfirmed && (!snapshot || !reviewRequired);
  useEffect(() => {
    // The pressed button took focus with it when it went.
    if (pressed && document.activeElement === document.body) inPlaceOfButton.current?.focus();
  }, [pressed, rule, unconfirmed]);
  useEffect(() => {
    if (!revision || revision === shownRevision.current) return;
    shownRevision.current = revision;
    if (pressed) onRulesChanged?.();
  }, [revision, pressed, onRulesChanged]);

  async function addRule() {
    if (!snapshot) return;
    await access.run(
      snapshot.revision,
      () => addCitadelWard(citadelId, { ...LOCAL_CHATS_RULE, expectedRevision: snapshot.revision }),
      { change: { type: "add_ward", ward: LOCAL_CHATS_RULE } },
    );
  }

  const link = (
    <NativeOwnerLink href="/settings/citadel#citadel-wards" scope={citadelId}>
      Open {CITADEL_PAGE_LABELS["citadel-wards"]}
    </NativeOwnerLink>
  );
  if (!snapshot && !error && !pressed) return null;
  if (structure && structure.charter?.modelPolicyDefault !== "local_only") return null;
  if (structure?.record?.lifecycleStatus === "archived" || rule === "deny") return null;
  if (rule === "route_local")
    return (
      <p ref={inPlaceOfButton} tabIndex={-1} className="text-sm text-fg-secondary">
        A rule keeps chats in this Citadel on models on this computer. {NOT_COVERED} {link}
      </p>
    );
  const known = snapshot && !access.loading && !unread && !unconfirmed;
  const checkAgain = !snapshot || unread ? access.reload : reviewRequired ? access.acceptReview : null;
  const problem = unread
    ? `Couldn't check this Citadel's rules${snapshot ? ", so nothing was saved" : ""}. ${error}`
    : (error ?? (reviewRequired ? "This Citadel changed since your review, so nothing was saved." : null));
  return (
    <div role="group" aria-label="Local models" className="space-y-2 text-sm text-fg-secondary">
      <p>
        {known
          ? `The model policy says local models only, but no rule enforces it. With a rule, every chat in this Citadel uses a model on this computer, or stops with a message. ${NOT_COVERED}`
          : "The model policy says local models only. It isn't known whether a rule enforces it."}
      </p>
      {problem ? (
        <p role="alert" className="break-words text-status-waiting">
          {problem}
        </p>
      ) : null}
      {unconfirmed ? (
        <p ref={inPlaceOfButton} tabIndex={-1}>
          {link}
        </p>
      ) : (
        <Button
          size="sm"
          loading={access.busy || access.loading}
          loadingLabel={access.busy ? "Adding the rule…" : "Checking the rules…"}
          onClick={() => {
            setPressed(true);
            void (checkAgain ?? addRule)();
          }}
        >
          {checkAgain ? "Check again" : LOCAL_CHATS_RULE.name}
        </Button>
      )}
    </div>
  );
}
