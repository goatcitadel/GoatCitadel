import { useId } from "react";
import { ChevronRight } from "lucide-react";
import type { ReviewRunRecord } from "@goatcitadel/contracts";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { RELATED_PAGES_LIST } from "../../../ui/RelatedPageRow";
import { TimeText } from "../../../ui/TimeText";
import { ListLimitFooter, useListLimit } from "../../work/WorkListLimit";
import { StatusDot } from "./StatusDot";
import type { OpenProject } from "./review-queries";
import { reviewHref } from "./review-routes";
import { describeFilesRead, describeOutcome } from "./review-text";

const SHOWN = 5;

export function EarlierReviews({ project, reviews }: { project: OpenProject; reviews: readonly ReviewRunRecord[] }) {
  const id = useId();
  const limit = useListLimit(reviews, SHOWN, "start");
  if (reviews.length === 0) return null;
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="mb-2 font-display text-md font-semibold text-fg">
        Earlier reviews
      </h3>
      <ul className={RELATED_PAGES_LIST}>
        {limit.visible.map((review) => (
          <ReviewRow key={review.reviewRunId} project={project} review={review} />
        ))}
      </ul>
      {/* The Gateway lists the newest 50, so this can't promise that there are no older ones. */}
      <ListLimitFooter limit={limit} noun="recent review" nounPlural="recent reviews" latest />
    </section>
  );
}

function ReviewRow({ project: { projectId }, review }: { project: OpenProject; review: ReviewRunRecord }) {
  const { label, tone } = describeOutcome(review);
  return (
    <li>
      <NativeOwnerLink
        href={reviewHref(projectId, review.reviewRunId)}
        scope={["project-review", review.reviewRunId]}
        onNavigate={() => restoreFocusAfterClose(null, null)}
        className="group flex min-h-13 w-full items-center gap-3 py-2 text-sm text-fg hover:no-underline"
      >
        {/* On a phone, a long outcome gets a line of its own. */}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="grow">
            <span className="block font-semibold group-hover:underline">{describeFilesRead(review)}</span>{" "}
            <TimeText value={review.createdAt} className="block text-xs text-fg-muted" />
          </span>{" "}
          <span className="flex items-baseline gap-2 text-fg-secondary">
            <StatusDot tone={tone} />
            {label}
          </span>
        </span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
      </NativeOwnerLink>
    </li>
  );
}
