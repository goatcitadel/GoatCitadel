import {
  canReplaceLessonClaim,
  type MemoryClaim,
  type MemoryLearningRecord,
  type TraceMemoryCandidatePromoteInput,
  type TraceMemoryCandidateRecord,
  type TraceMemoryCandidateResolution,
} from "@goatcitadel/contracts";

/**
 * The part of a save that names the lesson being replaced. Send the lesson the operator was shown, or the one they
 * chose: the Gateway refuses the save if that lesson has changed since.
 */
export function reviewedReplacement(
  candidate: Pick<TraceMemoryCandidateRecord, "promotionEligibility">,
  choice?: TraceMemoryCandidateResolution,
): Pick<TraceMemoryCandidatePromoteInput, "resolution"> {
  const { replaces, needsChoice } = candidate.promotionEligibility ?? {};
  if (replaces)
    return {
      resolution: { kind: "replace", learningId: replaces.learningId, expectedSourceHash: replaces.sourceHash },
    };
  return needsChoice && choice ? { resolution: choice } : {};
}

/** A saved lesson that can be named in a save. */
export type ReplaceableLesson = MemoryLearningRecord & { sourceHash: string };

/** The saved lessons this suggestion may replace, by the rule the Gateway applies when it is saved. */
export function replaceableLessons(
  candidate: Pick<TraceMemoryCandidateRecord, "workspaceId" | "metadata">,
  lessons: readonly MemoryLearningRecord[],
): ReplaceableLesson[] {
  const claim = candidate.metadata?.claim as MemoryClaim | undefined;
  return lessons.filter(
    (lesson): lesson is ReplaceableLesson =>
      lesson.workspaceId === candidate.workspaceId &&
      lesson.status === "trusted" &&
      Boolean(lesson.sourceHash) &&
      canReplaceLessonClaim(candidate.workspaceId, claim, lesson.claim),
  );
}
