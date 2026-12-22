import {
  ConflictError,
  memoryClaimKey,
  normalizeMemoryClaim,
  type MemoryClaim,
  type MemoryLearningRecord,
  type TraceMemoryCandidateRecord,
  type TraceMemoryCandidateResolution,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";

type Learnings = Pick<AsyncStorage["memoryLearnings"], "get" | "findClaim">;
export interface ReplacementTarget {
  learningId: string;
  expectedSourceHash: string;
}

const NATURAL_INTENTS: ReadonlySet<unknown> = new Set(["explicit_save", "correction", "inferred_candidate"]);
const WHICH_LESSON = "Which saved preference should this replace? Choose one, or save this as a new lesson.";
const UNREADABLE = "This suggestion is damaged and can't be saved. Reject it, then say the preference again in Chat.";

/** True for a suggestion made from the operator's own words, the only kind that can take over a saved lesson here. */
export function isNaturalMemoryIntent(value: unknown): boolean {
  return NATURAL_INTENTS.has(value);
}

/** True when a suggestion from the operator's words says what it answers in a form that can't be used here. */
export function hasUnreadableClaim(workspaceId: string, metadata: TraceMemoryCandidateRecord["metadata"]): boolean {
  if (!metadata?.claim || !isNaturalMemoryIntent(metadata.memoryIntent)) return false;
  try {
    memoryClaimKey(workspaceId, metadata.claim as MemoryClaim);
    return false;
  } catch {
    return true;
  }
}

/**
 * Says what saving a suggestion would replace, read when it is shown: the lesson it answers can be saved, reworded or
 * forgotten while the suggestion waits.
 */
export async function withReplacementChoice(
  candidate: TraceMemoryCandidateRecord,
  learnings: Learnings | undefined,
): Promise<TraceMemoryCandidateRecord> {
  if (candidate.status !== "proposed" || !isNaturalMemoryIntent(candidate.metadata?.memoryIntent)) return candidate;
  // One damaged suggestion must not keep the others from being listed.
  if (hasUnreadableClaim(candidate.workspaceId, candidate.metadata))
    return { ...candidate, promotionEligibility: { allowed: false, reason: UNREADABLE } };
  const matches = await savedAnswers(candidate, learnings);
  const [only] = matches;
  if (matches.length === 1 && only?.sourceHash) {
    const replaces = { learningId: only.learningId, insight: only.insight, sourceHash: only.sourceHash };
    return { ...candidate, promotionEligibility: { allowed: true, replaces } };
  }
  if (!matches.length && candidate.metadata?.memoryIntent !== "correction") return candidate;
  return { ...candidate, promotionEligibility: { allowed: false, reason: WHICH_LESSON, needsChoice: true } };
}

/** The lesson a save replaces, or undefined for a new lesson. It never lets a second answer in beside the first. */
export async function resolveReplacementTarget(
  candidate: TraceMemoryCandidateRecord,
  resolution: TraceMemoryCandidateResolution | undefined,
  learnings: Learnings | undefined,
): Promise<ReplacementTarget | undefined> {
  if (hasUnreadableClaim(candidate.workspaceId, candidate.metadata)) throw new ConflictError({ message: UNREADABLE });
  if (resolution?.kind === "replace") return await requireChosenLesson(candidate, resolution, learnings);
  if (!resolution && candidate.metadata?.memoryIntent === "correction") return requireRecordedTarget(candidate);
  const [saved] = await savedAnswers(candidate, learnings);
  if (saved)
    throw new ConflictError({
      message: `You already saved “${saved.insight}”. Refresh this suggestion and replace that lesson with it.`,
    });
  return undefined;
}

async function savedAnswers(
  candidate: TraceMemoryCandidateRecord,
  learnings: Learnings | undefined,
): Promise<MemoryLearningRecord[]> {
  const claim = readClaim(candidate);
  return claim?.identity.cardinality === "scalar" && learnings
    ? await learnings.findClaim(candidate.workspaceId, claim)
    : [];
}

async function requireChosenLesson(
  candidate: TraceMemoryCandidateRecord,
  chosen: ReplacementTarget,
  learnings: Learnings | undefined,
): Promise<ReplacementTarget> {
  const lesson = await learnings?.get(chosen.learningId);
  if (
    !lesson ||
    lesson.workspaceId !== candidate.workspaceId ||
    lesson.status !== "trusted" ||
    lesson.sourceHash !== chosen.expectedSourceHash
  )
    throw new ConflictError({ message: "The lesson to replace changed. Refresh and choose again." });
  const claim = readClaim(candidate);
  const sameQuestion =
    claim &&
    lesson.claim &&
    memoryClaimKey(lesson.workspaceId, lesson.claim) === memoryClaimKey(candidate.workspaceId, claim);
  if (lesson.claim && !sameQuestion)
    throw new ConflictError({
      message: `“${lesson.insight}” is about something else. Choose another lesson, or save this as a new one.`,
    });
  const other = (await savedAnswers(candidate, learnings)).find((saved) => saved.learningId !== lesson.learningId);
  if (other)
    throw new ConflictError({
      message: `You already saved “${other.insight}”. Replace that lesson instead, so only one answer is kept.`,
    });
  return { learningId: chosen.learningId, expectedSourceHash: chosen.expectedSourceHash };
}

function requireRecordedTarget(candidate: TraceMemoryCandidateRecord): ReplacementTarget {
  const target = candidate.metadata?.correctionTarget as
    | { sourceRef?: unknown; expectedSourceHash?: unknown }
    | undefined;
  if (
    !candidate.metadata?.claim ||
    typeof target?.sourceRef !== "string" ||
    typeof target.expectedSourceHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(target.expectedSourceHash)
  )
    throw new ConflictError({ message: "Choose the exact saved preference this correction should replace." });
  return { learningId: target.sourceRef, expectedSourceHash: target.expectedSourceHash };
}

function readClaim(candidate: TraceMemoryCandidateRecord): MemoryClaim | undefined {
  return candidate.metadata?.claim ? normalizeMemoryClaim(candidate.metadata.claim as MemoryClaim) : undefined;
}
