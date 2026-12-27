import { ArrowLeft, Eye, RotateCcw, Square } from "lucide-react";
import type { ReviewRunRecord } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { useCockpitTitleDetail } from "../../../app/cockpit-title-detail";
import { AreaHeader } from "../../../ui/AreaHeader";
import { AREA_PAGE } from "../../../ui/area-layout";
import { Button } from "../../../ui/Button";
import { Callout } from "../../../ui/Callout";
import { DisclosureSummary } from "../../../ui/DisclosureSummary";
import { EmptyState } from "../../../ui/EmptyState";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { HeaderAction, HeaderActionLabel } from "../../../ui/HeaderAction";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { TechnicalDetails } from "../../../ui/TechnicalDetails";
import { TimeText } from "../../../ui/TimeText";
import { FeatureOffNotice, listedFeatureFlag } from "../../settings/FeatureOffNotice";
import { useFeatureSwitchOn } from "../../settings/feature-switches";
import { ListLimitFooter, useListLimit } from "../../work/WorkListLimit";
import { ReviewFindings } from "./ReviewFindings";
import { ReviewModelName } from "./ReviewModelName";
import { ReviewProblem } from "./ReviewProblem";
import { ReviewModelProblems, ReviewProgress } from "./ReviewProgress";
import { ReviewSummary } from "./ReviewSummary";
import { HandoverButton, useFocusHandover } from "./focus-handover";
import { modelParts } from "./review-models";
import {
  REVIEW_SWITCH,
  hasFailed,
  isRunning,
  useProjectReview,
  useProjectReviews,
  useStartReview,
  useStopReview,
  type OpenProject,
} from "./review-queries";
import { projectHref, reviewHref } from "./review-routes";
import { OMISSIONS } from "./review-text";

const OMITTED_SHOWN = 20;
const READING = "Reading the review…";

/** One code review of a project: how far it is, or what it found and what the person did about it. */
export function ProjectReviewPage({ project, reviewRunId }: { project: OpenProject; reviewRunId: string }) {
  const mayBeOn = useFeatureSwitchOn(REVIEW_SWITCH) !== false;
  const saved = useProjectReview(project, reviewRunId, mayBeOn);
  const reviews = useProjectReviews(project, mayBeOn).data ?? [];
  const turnedOff = !mayBeOn || listedFeatureFlag(saved.error) === REVIEW_SWITCH;
  const start = useStartReview(project);
  const stop = useStopReview(project);
  const review = turnedOff ? undefined : saved.data;
  const name = review?.project?.name;
  const title = name ? `Code review of ${name}` : "Code review";
  useCockpitTitleDetail(name && title);

  const other = reviews.find((candidate) => isRunning(candidate) && candidate.reviewRunId !== reviewRunId);
  const again = { start: () => review && start.mutate(sameAgain(review)), pending: start.isPending };
  const problem = start.error ?? stop.error;
  return (
    <div className={AREA_PAGE}>
      <NativeOwnerLink
        href={projectHref(project.projectId)}
        scope={["project-review", reviewRunId]}
        onNavigate={() => restoreFocusAfterClose(null, null)}
        className="inline-flex min-h-8 items-center gap-2 text-sm font-medium max-sm:min-h-11"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        Back to {name ?? "the project"}
      </NativeOwnerLink>
      <AreaHeader
        title={title}
        actions={
          !review ? undefined : isRunning(review) ? (
            <StopAction pending={stop.isPending} onStop={() => stop.mutate(reviewRunId)} />
          ) : review.status !== "completed" ? undefined : other ? (
            <RunningReviewLink project={project} review={other} />
          ) : (
            <HeaderAction icon={RotateCcw} label="Review again" loading={again.pending} onClick={again.start} />
          )
        }
      >
        <ReviewSummary review={review} />
      </AreaHeader>
      {problem && !start.isPending && !stop.isPending ? <ReviewProblem error={problem} /> : null}
      {review && saved.error ? (
        <ReviewProblem error={saved.error} retrying={saved.isFetching} onRetry={() => void saved.refetch()} />
      ) : null}
      {turnedOff ? (
        <FeatureOffNotice flag={REVIEW_SWITCH}>Code review is turned off on this installation.</FeatureOffNotice>
      ) : !review ? (
        hasFailed(saved) ? (
          <EmptyState
            tone="error"
            title="This review can't be shown"
            description={saved.error ? describeApiError(saved.error).summary : READING}
            action={
              <HandoverButton loading={saved.isFetching} onClick={() => void saved.refetch()}>
                Try again
              </HandoverButton>
            }
          />
        ) : (
          <p className="text-sm text-fg-muted">{READING}</p>
        )
      ) : isRunning(review) ? (
        <ReviewProgress review={review} />
      ) : (
        <>
          {review.status === "completed" ? null : (
            <Unfinished project={project} review={review} other={other} again={again} />
          )}
          <Limits review={review} />
          <ReviewFindings project={project} review={review} reviews={reviews} reviewAgain={other ? undefined : again} />
        </>
      )}
      {review ? <Identity review={review} /> : null}
    </div>
  );
}

/** The same models, in the same order, with the same limit. */
function sameAgain({ project, preflight }: ReviewRunRecord) {
  const costLimitUsd = preflight?.costBudgetUsd;
  return {
    models: (project?.participants ?? []).map(({ providerId, model }) => ({ providerId, model })),
    ...(costLimitUsd === undefined ? {} : { costLimitUsd }),
  };
}

function StopAction({ pending, onStop }: { pending: boolean; onStop: () => void }) {
  // The review can also end by itself while the keyboard is on this button.
  const button = useFocusHandover();
  return <HeaderAction ref={button} icon={Square} label="Stop" loading={pending} onClick={onStop} />;
}

function RunningReviewLink({ project, review }: { project: OpenProject; review: ReviewRunRecord }) {
  return (
    <NativeOwnerLink
      href={reviewHref(project.projectId, review.reviewRunId)}
      scope={["project-review", review.reviewRunId]}
      onNavigate={() => restoreFocusAfterClose(null, null)}
      className="inline-flex min-h-9 items-center text-sm font-medium max-sm:min-h-11"
    >
      <HeaderActionLabel icon={Eye} label="Open the running review" />
    </NativeOwnerLink>
  );
}

/** Why a review ended early, and the ways to go on. */
function Unfinished({
  project,
  review,
  other,
  again,
}: {
  project: OpenProject;
  review: ReviewRunRecord;
  other: ReviewRunRecord | undefined;
  again: { start: () => void; pending: boolean };
}) {
  const parts = modelParts(review);
  const failed = parts.find(({ progress, detail }) => progress === "failed" && detail === review.error);
  return (
    <div className="grid gap-3">
      {review.status === "failed" ? (
        <Callout tone="error" announce={false}>
          {failed ? (
            <>
              <ReviewModelName model={failed} among={parts} />{" "}
              {failed.role === "reads" ? "couldn't read the changes" : "couldn't check the findings"}.{" "}
            </>
          ) : null}
          {review.error ?? "GoatCitadel couldn't finish it."}
        </Callout>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {other ? (
          <RunningReviewLink project={project} review={other} />
        ) : (
          <Button variant="primary" loading={again.pending} loadingLabel="Reading the changes…" onClick={again.start}>
            Try again
          </Button>
        )}
        <NativeOwnerLink
          href={projectHref(project.projectId)}
          scope={["project-review", review.reviewRunId]}
          onNavigate={() => restoreFocusAfterClose(null, null)}
          className="inline-flex items-center text-sm max-sm:min-h-11"
        >
          Change the models or the limit
        </NativeOwnerLink>
      </div>
    </div>
  );
}

/** What the person should know before they trust the findings. Without a model that read the changes there are none. */
function Limits({ review }: { review: ReviewRunRecord }) {
  if (!modelParts(review).some(({ progress }) => progress === "done")) return null;
  const saved = review.project?.filesSavedSince?.length ?? 0;
  const omitted = review.project?.omittedFiles ?? [];
  return (
    <>
      {saved > 0 ? (
        <Callout announce={false}>
          {plural(saved, "file")} {saved === 1 ? "was" : "were"} saved after this review started, so what it says about{" "}
          {saved === 1 ? "it" : "them"} may be out of date.
        </Callout>
      ) : null}
      {review.status === "failed" ? null : <ReviewModelProblems review={review} />}
      {omitted.length > 0 ? <OmittedFiles files={omitted} /> : null}
    </>
  );
}

function OmittedFiles({ files }: { files: NonNullable<ReviewRunRecord["project"]>["omittedFiles"] }) {
  const limit = useListLimit(files, OMITTED_SHOWN, "start");
  return (
    <details className="text-sm text-fg-secondary">
      <DisclosureSummary className="cursor-pointer py-3.5 font-medium text-accent sm:py-1">
        {plural(files.length, "changed file")} {files.length === 1 ? "wasn't" : "weren't"} read
      </DisclosureSummary>
      <ul className="mt-1 grid gap-1">
        {limit.visible.map(({ path, reason }) => (
          <li key={path} className="wrap-anywhere">
            {path} <span className="text-fg-muted">({OMISSIONS[reason]})</span>
          </li>
        ))}
      </ul>
      <ListLimitFooter limit={limit} noun="file" nounPlural="files" latest={false} />
    </details>
  );
}

function Identity({ review }: { review: ReviewRunRecord }) {
  return (
    <TechnicalDetails>
      <p>
        <TimeText prefix="Started" value={review.createdAt} absolute />
        {review.finishedAt ? (
          <>
            {" "}
            · <TimeText prefix="Ended" value={review.finishedAt} absolute />
          </>
        ) : null}
      </p>
      <p className="break-all">
        Review {review.reviewRunId} · Compared with commit {review.reviewedSha} · Folder {review.rootPath}
        {review.assemblyRunId ? ` · Assembly run ${review.assemblyRunId}` : ""}
      </p>
    </TechnicalDetails>
  );
}
