import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { OperatorInboxItem, TraceMemoryCandidateRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import {
  fetchTraceMemoryCandidate,
  promoteTraceMemoryCandidate,
  rejectTraceMemoryCandidate,
} from "@goatcitadel/mission-control-shared/api/memory";
import { reviewedReplacement } from "@goatcitadel/mission-control-shared/content/memory-replacement";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { queryKeys } from "../../data/query-keys";
import { LessonReplacementChoice, replaceableLessonsKey, useLessonChoice } from "../library/LessonReplacementChoice";
import { CHECKING_FOR_CHANGES, lastVersionNote, recordAnswered, recordView } from "../../data/record-view";
import { Button } from "../../ui/Button";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { classifyOperationFailure } from "./approval-operation-attempts";
import { canResolveInboxMemoryProposal } from "./memory-proposal-guard";
import { nullWhenMissing } from "./inbox-record-read";
import { memoryCandidateAuthorityLabels, memoryCandidateTypeLabels } from "./inbox-vocabulary";

/** The proposal by id; one that was decided or left this workspace is no longer waiting here. */
async function readCandidate(
  workspaceId: string,
  candidateId: string,
  signal?: AbortSignal,
): Promise<TraceMemoryCandidateRecord | null> {
  const candidate = await nullWhenMissing(fetchTraceMemoryCandidate(candidateId, { workspaceId, signal }));
  return candidate?.status === "proposed" ? candidate : null;
}

export function InboxMemoryProposalDetail({ item, workspaceId }: { item: OperatorInboxItem; workspaceId: string }) {
  const candidateId = item.source.proposalId;
  const queryClient = useQueryClient();
  const { activeWorkspaceId } = useUiPreferences();
  const scopeRef = useRef(activeWorkspaceId ?? "default");
  scopeRef.current = activeWorkspaceId ?? "default";
  const locked = useRef(false);
  const [pending, setPending] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [outcomeUncertain, setOutcomeUncertain] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const queryKey = ["memory", "candidate", workspaceId, candidateId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => readCandidate(workspaceId, candidateId!, signal),
    enabled: Boolean(candidateId),
    staleTime: 0,
  });
  const scopeChanged = scopeRef.current !== workspaceId;
  const view = recordView(query);
  const checking = view.phase === "checking";
  const lastVersion = lastVersionNote(view);
  const candidate = view.record ?? undefined;
  const choice = useLessonChoice(candidate);
  // A decided or changed proposal is superseded: drop it while it is read again (T15-M1).
  const rereadSuperseded = () => void queryClient.resetQueries({ queryKey, exact: true });
  const eligible = Boolean(
    candidate && !scopeChanged && canResolveInboxMemoryProposal(item, candidate, candidate, workspaceId),
  );

  async function resolve(review: { candidate: TraceMemoryCandidateRecord; action: "promote" | "reject" }) {
    if (!candidateId || locked.current || pending || completed || outcomeUncertain || scopeRef.current !== workspaceId)
      return;
    locked.current = true;
    setPending(true);
    setError("");
    let mutationAttempted = false;
    try {
      const latest = await readCandidate(workspaceId, candidateId);
      if (
        scopeRef.current !== workspaceId ||
        !canResolveInboxMemoryProposal(item, review.candidate, latest ?? undefined, workspaceId)
      ) {
        setError("The proposal changed or left the pending queue. Refresh its current record before deciding.");
        rereadSuperseded();
        return;
      }
      mutationAttempted = true;
      if (review.action === "promote") {
        const learning = await promoteTraceMemoryCandidate(candidateId, {
          workspaceId,
          expectedReviewHash: review.candidate.reviewHash ?? "",
          ...reviewedReplacement(review.candidate, choice.resolution),
        });
        if (
          learning.workspaceId !== workspaceId ||
          learning.status !== "trusted" ||
          learning.insight !== review.candidate.proposedInsight ||
          JSON.stringify(learning.sourceRefs) !== JSON.stringify(review.candidate.sourceRefs)
        ) {
          throw new Error("The saved learning did not match the reviewed proposal.");
        }
        setNotice("Promoted to workspace memory. Use Open Memory to see the saved learning.");
      } else {
        const rejected = await rejectTraceMemoryCandidate(candidateId, {
          workspaceId,
          expectedReviewHash: review.candidate.reviewHash ?? "",
        });
        if (
          rejected.candidateId !== candidateId ||
          rejected.workspaceId !== workspaceId ||
          rejected.status !== "rejected"
        ) {
          throw new Error("The saved proposal status did not match the rejection.");
        }
        setNotice("Proposal rejected.");
      }
      setCompleted(true);
      rereadSuperseded();
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox(workspaceId) });
    } catch (cause) {
      if (mutationAttempted && classifyOperationFailure(cause) === "refused") {
        // Gateway answered and recorded nothing: the decisions stay available, with the lessons read again.
        void queryClient.invalidateQueries({ queryKey: replaceableLessonsKey(workspaceId) });
        setError(`The decision was not accepted. ${describeApiError(cause).summary}`);
      } else if (mutationAttempted) {
        setOutcomeUncertain(true);
        setError(
          `Decision outcome is uncertain. Use Open Memory to check the proposal before taking another action. ${describeApiError(cause).summary}`,
        );
      } else {
        setError(`Could not check the current proposal. ${describeApiError(cause).summary}`);
      }
    } finally {
      locked.current = false;
      setPending(false);
    }
  }

  return (
    <section aria-label="Current memory proposal" className="space-y-3 border-t border-line-subtle pt-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-fg">Current memory proposal</h3>
        <Button
          size="sm"
          disabled={query.isFetching || pending || !candidateId}
          onClick={() => {
            setError("");
            void query.refetch();
          }}
        >
          Refresh
        </Button>
      </div>
      {!candidateId ? (
        <p role="alert" className="text-status-failed">
          This Inbox item has no proposal ID, so it can&apos;t be reviewed here. Use Open Memory to find it.
        </p>
      ) : null}
      {view.phase === "loading" ? (
        <p className="text-fg-muted">Loading the current proposal…</p>
      ) : checking ? (
        <p className="text-fg-muted">{CHECKING_FOR_CHANGES}</p>
      ) : null}
      {query.isError ? (
        <p role="alert" className="text-status-failed">
          {describeApiError(query.error).summary}
        </p>
      ) : null}
      {lastVersion ? <p className="text-fg-muted">{lastVersion}</p> : null}
      {recordAnswered(view) && candidateId && !candidate ? (
        <p className="text-fg-muted">
          This proposal is no longer waiting. Use Open Memory to check its current status.
        </p>
      ) : null}
      {candidate && candidate.workspaceId === workspaceId ? (
        <>
          <p className="text-fg-secondary">Proposed insight: {candidate.proposedInsight}</p>
          {candidate.promotionEligibility?.replaces ? (
            <p className="break-words">Replaces the saved lesson: {candidate.promotionEligibility.replaces.insight}</p>
          ) : null}
          {candidate.promotionEligibility?.reason && !choice.needed ? (
            <p>{candidate.promotionEligibility.reason}</p>
          ) : null}
          <p className="text-xs text-fg-muted">
            Type: {memoryCandidateTypeLabels[candidate.candidateType] ?? "Other"} · Source:{" "}
            {memoryCandidateAuthorityLabels[candidate.authority] ?? "Unknown source"} ·{" "}
            {plural(candidate.sourceRefs.length, "source reference")}
          </p>
          {candidate.sourceText ? (
            <details className="rounded-md bg-sunken p-3 text-fg-secondary">
              <summary className="cursor-pointer font-medium">Source excerpt</summary>
              <p className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words">{candidate.sourceText}</p>
            </details>
          ) : null}
          <p className="text-xs text-fg-muted">
            Promoting saves this insight to this workspace&apos;s long-term memory. It is checked again before saving.
          </p>
        </>
      ) : null}
      {scopeChanged || (candidate && candidate.workspaceId !== workspaceId) ? (
        <p role="alert" className="text-fg-secondary">
          {scopeChanged
            ? "The selected workspace changed. Open this item again in the current Inbox."
            : "The current proposal belongs to another workspace. No decision is available here."}
        </p>
      ) : null}
      {eligible && !completed && !outcomeUncertain ? (
        <>
          {choice.needed ? (
            <LessonReplacementChoice candidate={candidate!} choice={choice} disabled={pending || checking} />
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={pending || checking || choice.blocked}
              onClick={() => {
                if (choice.confirm()) void resolve({ candidate: candidate!, action: "promote" });
              }}
            >
              {choice.label("Promote to memory")}
            </Button>
            <Button
              size="sm"
              disabled={pending || checking}
              onClick={() => void resolve({ candidate: candidate!, action: "reject" })}
            >
              Reject proposal
            </Button>
          </div>
        </>
      ) : null}
      {pending ? <p className="text-fg-muted">Checking the current proposal and recording the decision…</p> : null}
      {notice ? (
        <p role="status" className="text-status-done">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-status-failed">
          {error}
        </p>
      ) : null}
      <NativeOwnerLink
        href="/library/memory"
        scope={[workspaceId, item.id]}
        className="w-fit text-sm font-medium text-accent hover:underline"
      >
        Open Memory
      </NativeOwnerLink>
    </section>
  );
}
