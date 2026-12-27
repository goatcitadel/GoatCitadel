import type {
  ProjectChangesPreview,
  ProjectReviewStartInput,
  ReviewFindingAction,
  ReviewFindingRecord,
  ReviewRunRecord,
} from "@goatcitadel/contracts";
import { request } from "./client-core.js";

/** A Chat project, with the workspace and Citadel it is shown in. */
export interface ReviewedProject {
  projectId: string;
  workspaceId?: string;
  citadelId?: string;
}

function address({ projectId, workspaceId, citadelId }: ReviewedProject, path: string): string {
  const scope = new URLSearchParams({ ...(workspaceId && { workspaceId }), ...(citadelId && { citadelId }) });
  return `/api/v1/review/projects/${encodeURIComponent(projectId)}/${path}${scope.toString() && `?${scope}`}`;
}

const reviewPath = (reviewRunId: string) => `runs/${encodeURIComponent(reviewRunId)}`;

export function fetchProjectChanges(project: ReviewedProject, signal?: AbortSignal) {
  return request<ProjectChangesPreview>(address(project, "changes"), { signal });
}

/** Newest first. */
export function fetchProjectReviews(project: ReviewedProject, signal?: AbortSignal) {
  return request<{ items: ReviewRunRecord[] }>(address(project, "runs"), { signal });
}

export function fetchProjectReview(project: ReviewedProject, reviewRunId: string, signal?: AbortSignal) {
  return request<ReviewRunRecord>(address(project, reviewPath(reviewRunId)), { signal });
}

/** Answers once the changes were read. The models then work on. */
export function startProjectReview(project: ReviewedProject, input: ProjectReviewStartInput) {
  return request<ReviewRunRecord>(address(project, "runs"), { method: "POST", body: JSON.stringify(input) });
}

export function stopProjectReview(project: ReviewedProject, reviewRunId: string) {
  return request<ReviewRunRecord>(address(project, `${reviewPath(reviewRunId)}/stop`), { method: "POST", body: "{}" });
}

export function changeProjectReviewFinding(
  project: ReviewedProject,
  reviewRunId: string,
  findingId: string,
  { kind, ...details }: ReviewFindingAction,
) {
  const path = `${reviewPath(reviewRunId)}/findings/${encodeURIComponent(findingId)}/${kind}`;
  return request<ReviewFindingRecord>(address(project, path), { method: "POST", body: JSON.stringify(details) });
}
