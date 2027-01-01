import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import type { AgentRunDetail, AgentRunRating } from "@goatcitadel/contracts";
import { rateAgentRun } from "@goatcitadel/mission-control-shared/api/agent-activity";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { Field } from "../../../ui/Field";
import { cockpitInputClass } from "../../../ui/input-class";
import { Section } from "../../../ui/Section";
import { useTestAction } from "../testing/use-test-action";
import { activityKeys } from "./activity-queries";

const CHOICES = [
  { id: "helpful", label: "Helpful", Icon: ThumbsUp },
  { id: "not_helpful", label: "Not helpful", Icon: ThumbsDown },
] as const;

/** A person's view of one run. A press saves at once; the note has its own Save. */
export function RunRating({ run, workspaceId }: { run: AgentRunDetail; workspaceId: string }) {
  const client = useQueryClient();
  const action = useTestAction(run.executionId);
  const saved = run.rating;
  const [note, setNote] = useState(saved?.note ?? "");
  const save = (name: string, rating: AgentRunRating["rating"] | null) =>
    void action.run(
      name,
      () =>
        rateAgentRun(workspaceId, run.executionId, { rating, ...(rating && note.trim() ? { note: note.trim() } : {}) }),
      (next) => {
        client.setQueryData(activityKeys.run(workspaceId, run.executionId), next);
        // A note goes with its rating, so the next one starts without it.
        if (!next.rating) setNote("");
        void client.invalidateQueries({ queryKey: activityKeys.lists(workspaceId) });
      },
    );
  return (
    <Section
      title="Was this helpful?"
      description="Your answer is counted here in Activity. No model sees it, and it changes nothing about the agent."
    >
      <div className="grid max-w-prose gap-3">
        <div role="group" aria-label="Was this helpful?" className="flex flex-wrap gap-2">
          {CHOICES.map(({ id, label, Icon }) => (
            <Button
              key={id}
              aria-pressed={saved?.rating === id}
              loading={action.busy === id}
              // Pressing the chosen one again takes the rating away.
              onClick={() => save(id, saved?.rating === id ? null : id)}
              className="aria-pressed:border-accent aria-pressed:bg-accent aria-pressed:text-accent-ink"
            >
              <Icon aria-hidden="true" className="size-4" />
              {label}
            </Button>
          ))}
        </div>
        {saved ? (
          <>
            <Field label="Note" help="Optional. For example, what was missing.">
              {(props) => (
                <textarea
                  {...props}
                  rows={2}
                  maxLength={2_000}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  className={cockpitInputClass}
                />
              )}
            </Field>
            <Button
              className="w-fit"
              disabled={note.trim() === (saved.note ?? "")}
              loading={action.busy === "note"}
              onClick={() => save("note", saved.rating)}
            >
              Save note
            </Button>
          </>
        ) : null}
        {action.error ? <Callout tone="error">{action.error}</Callout> : null}
      </div>
    </Section>
  );
}
