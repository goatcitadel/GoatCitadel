import { useEffect, useRef, useState } from "react";
import { sessionDraftSectionKey, useSessionDraft } from "../../../../features/native-routes/library/session-drafts";
import { getDirtySectionKeys, withDraftLeaveDecision } from "../../../../features/native-routes/library/use-form-dirty";
import { Button } from "../../../ui/Button";
import { Dialog } from "../../../ui/Dialog";
import { agentDraftKey } from "../AgentEditor";
import { EMPTY_DRAFT, type AgentDraft } from "../agent-draft";

/** A move that ends in the editor of the new agent takes its draft along, so there is nothing to ask. */
export function keepingNewAgent(move: () => void) {
  const own = agentDraftKey();
  withDraftLeaveDecision(
    getDirtySectionKeys().filter((key) => sessionDraftSectionKey(key) === own),
    move,
  );
}

/** Puts a starting point in the editor of a new agent. It asks first when one is unfinished there. */
export function StartAgent({
  next,
  onStarted,
  onCancel,
}: {
  next: AgentDraft;
  onStarted: () => void;
  onCancel: () => void;
}) {
  const draft = useSessionDraft<AgentDraft>(agentDraftKey(), EMPTY_DRAFT, undefined, { label: "New agent" });
  const [unfinished] = useState(draft.isDirty);
  const begun = useRef(false);
  function begin() {
    if (begun.current) return;
    begun.current = true;
    draft.setValue(next);
    keepingNewAgent(onStarted);
  }
  useEffect(() => {
    if (!unfinished) begin();
  });
  return (
    <Dialog
      open={unfinished}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title="Replace your unfinished agent?"
      description={`You haven't saved ${draft.value.name.trim() || "the new agent you started"} yet. Starting again discards it.`}
    >
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel}>Keep it</Button>
        <Button variant="danger" onClick={begin}>
          Replace it
        </Button>
      </div>
    </Dialog>
  );
}
