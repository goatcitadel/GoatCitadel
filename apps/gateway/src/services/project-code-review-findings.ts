import {
  ConflictError,
  ValidationError,
  type ReviewFindingAction,
  type ReviewFindingRecord,
  type ReviewProjectDetails,
  type ReviewRunRecord,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import type { TaskLifecycleService } from "./task-lifecycle-service.js";

type ActionKind = ReviewFindingAction["kind"];

const ALLOWED_FROM: Record<ActionKind, ReadonlyArray<ReviewFindingRecord["status"]>> = {
  accept: ["open", "fix_requested"],
  dismiss: ["open", "fix_requested"],
  reopen: ["dismissed", "closed"],
  "request-fix": ["open"],
  close: ["fix_requested"],
};

export const FINDING_EVENTS: Record<ActionKind, string> = {
  accept: "structured_review.finding_accepted",
  dismiss: "structured_review.finding_dismissed",
  reopen: "structured_review.finding_reopened",
  "request-fix": "structured_review.fix_requested",
  close: "structured_review.finding_closed",
};

export interface FindingChange {
  project: ReviewProjectDetails;
  finding: ReviewFindingRecord;
  action: ReviewFindingAction;
}

export interface FindingChangeHost {
  conversations: Pick<AsyncStorage["chatSessionProjects"], "get">;
  tasks: Pick<TaskLifecycleService, "createTask">;
  /** Rejects when the review is not one of the same project. */
  readReview(reviewRunId: string): Promise<ReviewRunRecord>;
}

/** What an action changes in a finding. A refusal comes before anything is created. */
export async function planFindingChange(
  host: FindingChangeHost,
  { project, finding, action }: FindingChange,
): Promise<Partial<ReviewFindingRecord>> {
  if (!ALLOWED_FROM[action.kind].includes(finding.status)) {
    throw new ConflictError({
      message: "This finding was changed in the meantime. Reload the page to see how it stands.",
    });
  }
  switch (action.kind) {
    case "accept":
      return { status: "accepted", linkedTaskId: await createTask(host.tasks, project, finding) };
    case "dismiss":
      return { status: "dismissed" };
    case "reopen":
      return { status: finding.fixRequestedAt ? "fix_requested" : "open", followUpReviewRunId: undefined };
    case "request-fix": {
      const link = await host.conversations.get(action.sessionId);
      if (link?.projectId !== project.projectId) {
        throw new ValidationError({ field: "sessionId", message: "This conversation is not in the reviewed project." });
      }
      return {
        status: "fix_requested",
        fixSessionId: action.sessionId,
        fixRequestedAt: new Date().toISOString(),
      };
    }
    case "close": {
      // A review reads only uncommitted changes, so none can follow a fix that was committed.
      if (action.followUpReviewRunId === undefined) return { status: "closed" };
      const followUp = await host.readReview(action.followUpReviewRunId);
      if (followUp.status !== "completed" || followUp.createdAt <= (finding.fixRequestedAt ?? "")) {
        throw new ConflictError({
          message: "Only a review that started after the fix was asked for, and has finished, can show that it worked.",
        });
      }
      return { status: "closed", followUpReviewRunId: followUp.reviewRunId };
    }
  }
}

/** The files this finding is about, as far as a model really read them, or all that were read when it names none. */
export function reviewedFilesOf(finding: ReviewFindingRecord, reviewed: readonly string[]): string[] {
  const own = reviewed.filter((file) => finding.files.includes(file));
  return own.length > 0 ? own : [...reviewed];
}

async function createTask(
  tasks: FindingChangeHost["tasks"],
  { workspaceId, name }: ReviewProjectDetails,
  finding: ReviewFindingRecord,
): Promise<string> {
  const { taskId } = await tasks.createTask({
    workspaceId,
    title: finding.title,
    description: [
      finding.summary,
      `Where: ${describePlace(finding)}`,
      ...(finding.suggestedFix ? [`Suggested fix: ${finding.suggestedFix}`] : []),
      `From a code review of ${name}.`,
    ].join("\n\n"),
    status: "inbox",
    priority: finding.priority,
    // Tasks by "review-readiness" count as open findings of GoatCitadel's own release.
    createdBy: "code-review",
  });
  return taskId;
}

function describePlace({ files, evidence }: ReviewFindingRecord): string {
  const [place] = evidence ?? [];
  if (files.length === 0) return "no single file";
  if (!place?.startLine) return files.join(", ");
  const { startLine, endLine = startLine } = place;
  return `${files.join(", ")}, ${endLine > startLine ? `lines ${startLine} to ${endLine}` : `line ${startLine}`}`;
}
