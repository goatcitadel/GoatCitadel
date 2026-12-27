import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { ProjectChangesPreview } from "@goatcitadel/contracts";
import { Button } from "../../../ui/Button";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { NativeOwnerLink } from "../../../ui/NativeOwnerLink";
import { Section } from "../../../ui/Section";
import { FeatureOffNotice, listedFeatureFlag } from "../../settings/FeatureOffNotice";
import { useFeatureSwitchOn } from "../../settings/feature-switches";
import { EarlierReviews } from "./EarlierReviews";
import { ReviewProblem } from "./ReviewProblem";
import { ReviewStartForm } from "./ReviewStartForm";
import { HandoverButton } from "./focus-handover";
import {
  REVIEW_SWITCH,
  hasFailed,
  isRunning,
  useProjectChanges,
  useProjectReviews,
  type OpenProject,
} from "./review-queries";
import { reviewHref } from "./review-routes";
import { NOTHING_TO_REVIEW } from "./review-text";

const TITLE = "Code review";

/** Code reviews of the uncommitted changes in a project's folder, on the project's page. */
export function ProjectReviewSection({
  project,
  folder,
  archived,
  onEditProject,
}: {
  project: OpenProject;
  /** The project's folder as it is saved now. */
  folder: string;
  archived: boolean;
  onEditProject: () => void;
}) {
  const mayBeOn = useFeatureSwitchOn(REVIEW_SWITCH) !== false;
  const reviews = useProjectReviews(project, mayBeOn);
  const changes = useProjectChanges(project, folder, mayBeOn && !archived);
  const running = reviews.data?.find(isRunning);
  const error = reviews.error ?? changes.error;
  if (!mayBeOn || listedFeatureFlag(error) === REVIEW_SWITCH)
    return (
      <Section title={TITLE} description={describeChanges(undefined)}>
        <FeatureOffNotice flag={REVIEW_SWITCH}>Code review is turned off on this installation.</FeatureOffNotice>
      </Section>
    );
  return (
    <Section title={TITLE} description={describeChanges(archived ? undefined : changes.data)}>
      <div className="grid gap-5">
        {running ? (
          <p className="text-sm text-fg-secondary">
            A review of this project is running.{" "}
            <NativeOwnerLink
              href={reviewHref(project.projectId, running.reviewRunId)}
              scope={["project-review", running.reviewRunId]}
              onNavigate={() => restoreFocusAfterClose(null, null)}
              className="underline"
            >
              See how far it is
            </NativeOwnerLink>
          </p>
        ) : archived ? (
          <p className="text-sm text-fg-secondary">Restore this project to review its changes.</p>
        ) : changes.data ? (
          <NextStep
            project={project}
            changes={changes.data}
            checking={changes.isFetching}
            onCheck={() => void changes.refetch()}
            onEditProject={onEditProject}
          />
        ) : error ? null : (
          <p className="text-sm text-fg-muted">Reading the project's changes…</p>
        )}
        {hasFailed(reviews) || hasFailed(changes) ? (
          <ReviewProblem
            error={error}
            retrying={changes.isFetching || reviews.isFetching}
            onRetry={() => {
              if (!archived) void changes.refetch();
              void reviews.refetch();
            }}
          />
        ) : null}
        <EarlierReviews project={project} reviews={reviews.data?.filter((review) => !isRunning(review)) ?? []} />
      </div>
    </Section>
  );
}

function describeChanges(changes: ProjectChangesPreview | undefined): string {
  const count =
    changes?.state === "ready" ? `${plural(changes.changedFiles, "file")} changed since the last commit. ` : "";
  return `${count}Models read the changes and list what looks wrong. They can't edit anything.`;
}

function NextStep({
  project,
  changes: { state },
  checking,
  onCheck,
  onEditProject,
}: {
  project: OpenProject;
  changes: ProjectChangesPreview;
  checking: boolean;
  onCheck: () => void;
  onEditProject: () => void;
}) {
  if (state === "ready") return <ReviewStartForm project={project} />;
  const { text, next } = NOTHING_TO_REVIEW[state];
  return (
    <div className="grid justify-items-start gap-2">
      <p className="text-sm text-fg-secondary">{text}</p>
      <div className="flex flex-wrap gap-2">
        {next.includes("edit") ? <Button onClick={onEditProject}>Edit project</Button> : null}
        {next.includes("check") ? (
          <HandoverButton loading={checking} loadingLabel="Checking…" onClick={onCheck}>
            Check again
          </HandoverButton>
        ) : null}
      </div>
    </div>
  );
}
