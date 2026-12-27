import { useEffect, useRef, useState } from "react";
import type { ReviewFindingRecord, ReviewRunRecord } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { EmptyState } from "../../../ui/EmptyState";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { ReviewFinding, findingAnchor } from "./ReviewFinding";
import { closingReview, countFound, findingGroup, groupFindings, type FindingGroupId } from "./review-groups";
import type { OpenProject } from "./review-queries";

const GROUPS = [
  { id: "before_ship", title: "Fix before you ship", color: "text-status-failed" },
  { id: "worth_fixing", title: "Worth fixing", color: "text-status-waiting" },
  { id: "fix_made", title: "Check the fix", color: "text-fg" },
] as const;

export function ReviewFindings({
  project,
  review,
  reviews,
  reviewAgain,
}: {
  project: OpenProject;
  review: ReviewRunRecord;
  /** All reviews of the project, newest first. */
  reviews: readonly ReviewRunRecord[];
  reviewAgain?: { start: () => void; pending: boolean };
}) {
  const [keptIn, setKeptIn] = useState<ReadonlyMap<string, FindingGroupId>>(new Map());
  const changed = useRef<string>(undefined);
  useEffect(() => {
    if (!changed.current) return;
    // The button that was pressed went away with the change.
    restoreFocusAfterClose(null, document.getElementById(findingAnchor(changed.current)));
    changed.current = undefined;
  }, [review.findings]);
  const onChanged = (finding: ReviewFindingRecord) => {
    changed.current = finding.findingId;
    setKeptIn((kept) => {
      const group = kept.get(finding.findingId) ?? findingGroup(finding);
      return group === "handled" ? kept : new Map(kept).set(finding.findingId, group);
    });
  };
  const groups = groupFindings(review.findings, keptIn);
  const show = (finding: ReviewFindingRecord, folded = false) => (
    <ReviewFinding
      key={finding.findingId}
      project={project}
      finding={finding}
      laterReviewId={closingReview(finding, reviews)?.reviewRunId}
      folded={folded}
      reviewAgain={reviewAgain}
      onChanged={onChanged}
    />
  );
  const shown = GROUPS.filter(({ id }) => groups[id].length > 0);
  return (
    <>
      {shown.length === 0 && review.status === "completed" ? <NothingLeft review={review} /> : null}
      {shown.map(({ id, title, color }) => (
        <section
          key={id}
          aria-labelledby={`review-${id}`}
          className="border-t border-line-subtle pt-4 first:border-t-0 first:pt-0"
        >
          <h2 id={`review-${id}`} className={`font-display text-md font-semibold ${color}`}>
            {title}
          </h2>
          <div className="divide-y divide-line-subtle">{groups[id].map((finding) => show(finding))}</div>
        </section>
      ))}
      {groups.handled.length > 0 ? (
        <details className="border-t border-line-subtle pt-2 text-sm">
          <DisclosureSummary className="cursor-pointer py-3.5 font-medium text-accent sm:py-1">
            {plural(groups.handled.length, "handled finding")}
          </DisclosureSummary>
          <div className="divide-y divide-line-subtle">{groups.handled.map((finding) => show(finding, true))}</div>
        </details>
      ) : null}
    </>
  );
}

function NothingLeft({ review: { findings } }: { review: ReviewRunRecord }) {
  return countFound(findings) > 0 ? (
    <EmptyState title="All handled" description="You have dealt with everything that this review found." />
  ) : (
    <EmptyState
      title="Nothing found"
      description="The models reported no problems. A review can miss things, so it doesn't replace your own tests."
    />
  );
}
