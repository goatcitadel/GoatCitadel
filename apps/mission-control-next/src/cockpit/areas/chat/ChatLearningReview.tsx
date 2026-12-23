import { useId, useState } from "react";
import type { TraceMemoryCandidateRecord, TraceMemoryCandidateResolution } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { Button } from "../../ui/Button";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { cockpitInputClass } from "../../ui/input-class";
import { LessonReplacementChoice, useLessonChoice } from "../library/LessonReplacementChoice";
/** The Gateway sets aside a lesson that says what is already saved. Nobody rejected it. */
const AUTO_SAVE_ACTOR_ID = "system:learned-memory-auto-save";

export interface ChatLearningReviewProps {
  candidate: TraceMemoryCandidateRecord;
  pending?: boolean;
  readOnly?: boolean;
  onDecision: (
    candidate: TraceMemoryCandidateRecord,
    action: "promote" | "reject",
    resolution?: TraceMemoryCandidateResolution,
  ) => void | Promise<void>;
  onEdit?: (candidate: TraceMemoryCandidateRecord, content: string) => void | Promise<void>;
}
export function ChatLearningReview({ candidate, pending, readOnly, onDecision, onEdit }: ChatLearningReviewProps) {
  const id = useId(),
    [edit, setEdit] = useState<{ hash: string; content: string }>();
  const choice = useLessonChoice(candidate);
  const stale = edit && edit.hash !== candidate.reviewHash,
    eligible = candidate.status === "proposed" && Boolean(candidate.reviewHash) && !pending && !readOnly;
  return (
    <section aria-label="Proposed lesson" className="min-w-0 space-y-2 border-t border-line-subtle pt-3">
      <p className="text-xs font-medium text-fg-muted">
        {candidate.status === "proposed"
          ? "Proposed lesson · awaiting your review"
          : candidate.status === "rejected"
            ? candidate.actorId === AUTO_SAVE_ACTOR_ID
              ? "Already saved to memory"
              : "Lesson rejected"
            : candidate.status === "promoted"
              ? "Saved to memory"
              : "Lesson review recorded"}
      </p>
      <p className="whitespace-pre-wrap break-words text-fg">{candidate.proposedInsight}</p>
      <details>
        <summary className="cursor-pointer">Source and scope</summary>
        <p className="whitespace-pre-wrap break-words">{candidate.sourceText}</p>
        <p>Scoped to this workspace · {plural(candidate.sourceRefs.length, "source reference")}</p>
      </details>
      <TechnicalDetails>
        <code>Workspace {candidate.workspaceId}</code>
      </TechnicalDetails>
      {candidate.status === "proposed" ? (
        <>
          {candidate.promotionEligibility?.replaces ? (
            <p className="break-words">Replaces the saved lesson: {candidate.promotionEligibility.replaces.insight}</p>
          ) : null}
          {choice.needed ? (
            <LessonReplacementChoice candidate={candidate} choice={choice} disabled={!eligible} />
          ) : candidate.promotionEligibility?.reason ? (
            <p>{candidate.promotionEligibility.reason}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={!eligible || Boolean(edit) || choice.blocked}
              data-learning-save
              onClick={() => {
                if (!choice.confirm()) return;
                if (choice.resolution) void onDecision(candidate, "promote", choice.resolution);
                else void onDecision(candidate, "promote");
              }}
            >
              {choice.label("Save to memory")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!eligible}
              onClick={() => void onDecision(candidate, "reject")}
            >
              Reject
            </Button>
            {onEdit ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={!eligible || !candidate.editEligibility?.allowed}
                onClick={() => setEdit({ hash: candidate.reviewHash!, content: candidate.proposedInsight })}
              >
                Edit lesson
              </Button>
            ) : null}
          </div>
          {!candidate.reviewHash ? <p>Refresh the exact proposal before deciding.</p> : null}
          {onEdit && candidate.editEligibility?.reason ? (
            <p className="text-xs">{candidate.editEligibility.reason}</p>
          ) : null}
          {edit ? (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (eligible && !stale && edit.content.trim())
                  void Promise.resolve(onEdit?.(candidate, edit.content.trim()))
                    .then(() => setEdit(undefined))
                    .catch(() => {
                      // Keep the draft open while the receipt owner displays the error.
                    });
              }}
            >
              <label htmlFor={id}>Reviewed lesson</label>
              <textarea
                id={id}
                className={cockpitInputClass}
                rows={4}
                maxLength={1000}
                value={edit.content}
                onChange={(event) => setEdit({ ...edit, content: event.currentTarget.value })}
              />
              {stale ? (
                <p role="alert">
                  The proposal changed while you were editing. Your draft is kept; copy it before reviewing the latest
                  version.
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" type="submit" disabled={!eligible || Boolean(stale) || !edit.content.trim()}>
                  Update proposal
                </Button>
                <Button
                  size="sm"
                  type="button"
                  variant="secondary"
                  disabled={pending}
                  onClick={() => setEdit(undefined)}
                >
                  Keep original
                </Button>
              </div>
              <p className="text-xs">Updating keeps this lesson inactive. Review its new wording before saving it.</p>
            </form>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
