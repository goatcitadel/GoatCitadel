import type { ReviewRunRecord } from "@goatcitadel/contracts";
import type { StatusTone } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { Callout } from "../../../ui/Callout";
import { RELATED_PAGES_LIST } from "../../../ui/RelatedPageRow";
import { StatusDot } from "./StatusDot";
import { ReviewModelName } from "./ReviewModelName";
import { modelParts, type ModelPart } from "./review-models";

const DOING: Record<ModelPart["role"], Record<ModelPart["progress"], string>> = {
  reads: {
    waiting: "Waiting for its turn",
    working: "Reading the changes",
    done: "Read the changes",
    failed: "Couldn't read the changes",
  },
  checks: {
    waiting: "Waiting for its turn",
    working: "Checking the findings",
    done: "Checked the findings",
    failed: "Couldn't check the findings",
  },
};

const DID: Record<ModelPart["role"], Partial<Record<ModelPart["progress"], string>>> = {
  reads: { done: "read the changes", failed: "couldn't read the changes" },
  checks: { done: "checked the findings", failed: "couldn't check the findings" },
};

const TONE: Record<ModelPart["progress"], StatusTone> = {
  waiting: "neutral",
  working: "running",
  done: "done",
  failed: "failed",
};

/** What each model of a running review is doing. The page's summary announces it. */
export function ReviewProgress({ review }: { review: ReviewRunRecord }) {
  const parts = modelParts(review);
  return (
    <div className="grid gap-3">
      <ul className={RELATED_PAGES_LIST}>
        {parts.map((part, at) => (
          <li key={at} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
            <span className="min-w-0 flex-1 font-medium text-fg wrap-anywhere">
              <ReviewModelName model={part} among={parts} />
            </span>{" "}
            <span className="flex items-center gap-2 text-fg-secondary">
              <StatusDot tone={TONE[part.progress]} />
              {DOING[part.role][part.progress]}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-sm text-fg-muted">You can leave this page. The review goes on.</p>
    </div>
  );
}

/** What a model of a finished review could not do, or left out. */
export function ReviewModelProblems({ review }: { review: ReviewRunRecord }) {
  const parts = modelParts(review);
  return parts.map((part, at) =>
    part.detail ? (
      <Callout key={at} tone={part.progress === "failed" ? "warning" : "info"} announce={false}>
        <ReviewModelName model={part} among={parts} /> {DID[part.role][part.progress]}. {part.detail}
      </Callout>
    ) : null,
  );
}
