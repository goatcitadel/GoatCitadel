import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentTestCriterion } from "@goatcitadel/contracts";
import { saveAgentTestCase } from "@goatcitadel/mission-control-shared/api/agent-tests";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Dialog } from "../../../ui/Dialog";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { oneLine } from "./test-words";
import { testKeys } from "./testing-queries";
import { useTestAction } from "./use-test-action";

interface Props {
  workspaceId: string;
  assignment: string;
  criteria: AgentTestCriterion[];
  onClose: () => void;
}

/** Keeps the assignment and what it is scored on. Who takes the test is chosen each time. */
export function SaveTestDialog({ open, ...props }: Props & { open: boolean }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
      title="Save this test"
      description="Keeps the assignment and what you score it on. You choose the agents each time."
    >
      {open ? <SaveTestForm {...props} /> : null}
    </Dialog>
  );
}

function SaveTestForm({ workspaceId, assignment, criteria, onClose }: Props) {
  const client = useQueryClient();
  const action = useTestAction("save");
  const [title, setTitle] = useState(() => oneLine(assignment).slice(0, 80));
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!title.trim()) return;
        void action.run(
          "save",
          () => saveAgentTestCase({ workspaceId, title, assignment, criteria }),
          () => {
            // Not awaited: by the time the list is back, this could close a dialog opened since.
            void client.invalidateQueries({ queryKey: testKeys.cases(workspaceId) });
            onClose();
          },
        );
      }}
    >
      <Field label="Name">
        {(props) => (
          <input
            {...props}
            maxLength={200}
            className={cockpitInputClass}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </Field>
      {action.error ? <Callout tone="error">{action.error}</Callout> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          type="submit"
          variant="primary"
          disabled={!title.trim()}
          loading={Boolean(action.busy)}
          loadingLabel="Saving…"
        >
          Save
        </Button>
      </div>
    </form>
  );
}
