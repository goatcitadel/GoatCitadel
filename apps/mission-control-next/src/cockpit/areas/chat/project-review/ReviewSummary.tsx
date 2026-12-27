import type { ReviewRunRecord } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { ReviewModelName, ReviewModelNames } from "./ReviewModelName";
import { countFound } from "./review-groups";
import { modelParts } from "./review-models";
import { describeFilesRead } from "./review-text";

/** The line under the page's title. It is announced as the review moves on, so it stays on the page throughout. */
export function ReviewSummary({ review }: { review: ReviewRunRecord | undefined }) {
  return (
    <p role="status" className="mt-1 text-base text-fg-secondary">
      {review ? <Sentence review={review} /> : null}
    </p>
  );
}

function Sentence({ review }: { review: ReviewRunRecord }) {
  const parts = modelParts(review);
  const files = describeFilesRead(review);
  switch (review.status) {
    case "queued":
      return <>The review is about to start.</>;
    case "running": {
      const active = parts.find(({ progress }) => progress === "working" || progress === "waiting");
      if (!active) return <>The review is almost done.</>;
      return (
        <>
          <ReviewModelName model={active} among={parts} />{" "}
          {active.role === "reads" ? `is reading ${files}.` : "is checking the findings."}
        </>
      );
    }
    case "failed":
      return <>This review didn't finish.</>;
    case "cancelled":
      return <>This review was stopped.</>;
    case "completed": {
      const found = countFound(review.findings);
      return (
        <>
          {files}, read by <ReviewModelNames models={parts.filter(({ progress }) => progress === "done")} />.{" "}
          {found > 0 ? plural(found, "finding") : "No findings"}.
        </>
      );
    }
  }
}
