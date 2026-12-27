import type {
  AssemblyParticipantModel,
  ReviewFindingInput,
  ReviewFindingRecord,
  ReviewModelReceipt,
} from "@goatcitadel/contracts";
import type { ReviewMaterial } from "./code-review-material.js";
import {
  UNREADABLE_REPLY,
  askReviewModel,
  type ReviewModelCall,
  type ReviewModelFailure,
  type ReviewModelHost,
} from "./code-review-model-call.js";
import {
  buildReviewMessages,
  readReviewAnswer,
  type ReviewAnswer,
  type StandingFinding,
} from "./code-review-prompt.js";

const SKIPPED_SOME = "It skipped some of the findings it had to check.";

export interface CodeReview {
  assemblyRunId: string;
  workspaceId: string;
  /** In the order they read: the first looks for problems, each later one also checks what came before it. */
  participants: readonly AssemblyParticipantModel[];
  material: ReviewMaterial;
  costLimitUsd?: number;
  signal: AbortSignal;
}

/**
 * Saves a review as it goes, so that a review that is stopped keeps what its finished models found. Each of these
 * rejects once the review has ended, which also ends `runCodeReview`.
 */
export interface CodeReviewRecorder {
  progress(receipts: ReviewModelReceipt[]): Promise<void>;
  /** Returns the ids of the saved findings, in the same order. */
  add(findings: readonly ReviewFindingInput[]): Promise<string[]>;
  reject(findingId: string, by: NonNullable<ReviewFindingRecord["rejectedBy"]>): Promise<void>;
}

type SavedFinding = StandingFinding & { findingId: string };
type ReviewTurn = (ReviewAnswer & { providerId: string; model: string; failure?: undefined }) | ReviewModelFailure;

/**
 * Has each model read the changes in turn. A review without its first reading says nothing about the changes, so that
 * failure is the review's own; a later model that fails leaves the findings unchecked by it, which its receipt says.
 */
export async function runCodeReview(
  host: ReviewModelHost,
  review: CodeReview,
  recorder: CodeReviewRecorder,
): Promise<{ error?: string }> {
  let receipts = review.participants.map(
    ({ providerId, model }, index): ReviewModelReceipt => ({
      role: index === 0 ? "reads" : "checks",
      providerId,
      model,
      runId: review.assemblyRunId,
      progress: "waiting",
    }),
  );
  const note = async (index: number, change: Partial<ReviewModelReceipt>) => {
    receipts = receipts.map((receipt, at) => (at === index ? { ...receipt, ...change } : receipt));
    await recorder.progress(receipts);
  };
  const mostUsd = new Map<string, number>();
  let standing: SavedFinding[] = [];
  let found = 0;

  for (const [index, participant] of review.participants.entries()) {
    await note(index, { progress: "working" });
    const turn = await takeTurn(host, { ...review, mostUsd }, participant, index === 0 ? undefined : standing);
    if (turn.failure !== undefined) {
      await note(index, { progress: "failed", detail: turn.failure });
      if (index === 0 || turn.endsReview) return { error: turn.failure };
      continue;
    }
    const { providerId, model } = turn;
    for (const { id, findingId } of standing) {
      const reason = turn.rejected.get(id);
      if (reason !== undefined) await recorder.reject(findingId, { providerId, model, ...(reason ? { reason } : {}) });
    }
    const added = (await recorder.add(turn.findings)).map((findingId, at) => ({
      id: `F${found + at + 1}`,
      findingId,
      finding: turn.findings[at]!,
    }));
    found += added.length;
    standing = [...standing.filter(({ id }) => !turn.rejected.has(id)), ...added];
    const detail = describeGaps(turn);
    await note(index, { providerId, model, progress: "done", ...(detail ? { detail } : {}) });
  }
  return {};
}

function describeGaps({ checkedAll, unreadable }: ReviewAnswer): string {
  const lost =
    unreadable === 1
      ? "One of its findings was in a form that GoatCitadel couldn't read."
      : `${unreadable} of its findings were in a form that GoatCitadel couldn't read.`;
  return [...(checkedAll ? [] : [SKIPPED_SOME]), ...(unreadable > 0 ? [lost] : [])].join(" ");
}

async function takeTurn(
  host: ReviewModelHost,
  review: CodeReview & Pick<ReviewModelCall, "mostUsd">,
  participant: AssemblyParticipantModel,
  standing: SavedFinding[] | undefined,
): Promise<ReviewTurn> {
  const { material, assemblyRunId, workspaceId, costLimitUsd, mostUsd, signal } = review;
  const reply = await askReviewModel(host, {
    participant,
    stage: standing ? "S2_blind_review" : "S1_submit",
    messages: buildReviewMessages(material, standing),
    assemblyRunId,
    workspaceId,
    costLimitUsd,
    mostUsd,
    signal,
  });
  if (reply.failure !== undefined) return reply;
  const { text, providerId, model } = reply;
  const answer = readReviewAnswer(text, material, standing);
  return answer ? { ...answer, providerId, model } : UNREADABLE_REPLY;
}
