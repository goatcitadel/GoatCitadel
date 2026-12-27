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

/** Stands for any chat model. A rule that names one provider doesn't match it. */
const ANY_CHAT_MODEL = "model.chat.(any)";

/** What the rules do to chats with any model. Chats only follow these two effects. */
function ruleForEveryChat(wards: CitadelWard[]) {
  return evaluateWards(
    wards.filter(({ effect }) => effect === "deny" || effect === "route_local"),
    ANY_CHAT_MODEL,
  );
}

/** A Citadel's "Local models only" is a saved wish. This says whether a rule enforces it, and offers the rule if not. */
export function CitadelLocalModelsRule({ citadelId }: { citadelId: string }) {
  const access = useCitadelAccessReview(citadelId);
  const enforced = useRef<HTMLParagraphElement>(null);
  const [added, setAdded] = useState(false);
  const { snapshot } = access;
  const structure = snapshot?.structure;
  const rule = snapshot ? ruleForEveryChat(snapshot.wards) : null;
  useEffect(() => {
    if (added) enforced.current?.focus();
  }, [added]);

  async function addRule() {
    if (!snapshot) return;
    const saved = await access.run(
      snapshot.revision,
      () => addCitadelWard(citadelId, { ...LOCAL_CHATS_RULE, expectedRevision: snapshot.revision }),
      { change: { type: "add_ward", ward: LOCAL_CHATS_RULE } },
    );
    if (saved) setAdded(true);
  }

  const link = (
    <NativeOwnerLink href="/settings/citadel#citadel-wards" scope={citadelId}>
      Open {CITADEL_PAGE_LABELS["citadel-wards"]}
    </NativeOwnerLink>
  );
  if (!snapshot && !access.error) return null;
  if (structure && structure.charter?.modelPolicyDefault !== "local_only") return null;
  if (structure?.record?.lifecycleStatus === "archived" || rule === "deny") return null;
  if (rule === "route_local")
    return (
      <p ref={enforced} tabIndex={-1} className="text-sm text-fg-secondary">
        A rule keeps chats in this Citadel on models on this computer. {link}
      </p>
    );
  const checkAgain = !snapshot ? () => void access.reload() : access.reviewRequired ? access.acceptReview : null;
  return (
    <div role="group" aria-label="Local models" className="space-y-2 text-sm text-fg-secondary">
      <p>
        The model policy says local models only, but no rule enforces it. With a rule, every chat in this Citadel uses a
        model on this computer, or stops with a message when there is none. Making images isn&apos;t covered.
      </p>
      {access.error ? (
        <p role="alert" className="break-words text-status-waiting">
          {snapshot ? access.error : `Couldn't check this Citadel's rules. ${access.error}`}
        </p>
      ) : null}
      {access.attempt.phase === "uncertain" ? (
        link
      ) : (
        <Button
          size="sm"
          loading={access.busy || access.loading}
          loadingLabel={access.busy ? "Adding the rule…" : "Checking the rules…"}
          onClick={checkAgain ?? (() => void addRule())}
        >
          {checkAgain ? "Check again" : LOCAL_CHATS_RULE.name}
        </Button>
      )}
    </div>
  );
}
