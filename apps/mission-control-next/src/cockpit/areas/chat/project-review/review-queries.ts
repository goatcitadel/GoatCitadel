import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { ProjectReviewStartInput, ReviewRunRecord } from "@goatcitadel/contracts";
import {
  fetchProjectChanges,
  fetchProjectReview,
  fetchProjectReviews,
  startProjectReview,
  stopProjectReview,
} from "@goatcitadel/mission-control-shared/api/project-code-reviews";
import { useProjectAccess } from "../../../../features/native-routes/projects/use-project-access";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { reviewHref } from "./review-routes";

export const REVIEW_SWITCH = "structuredReviewV2Enabled";
const RUNNING_POLL_MS = 3_000;

/** A Chat project as the person has it open. */
export interface OpenProject {
  projectId: string;
  workspaceId: string;
  citadelId?: string;
}

export function isRunning({ status }: ReviewRunRecord): boolean {
  return status === "queued" || status === "running";
}

export function useReviewAccess({ projectId, workspaceId, citadelId }: OpenProject) {
  const { identity, current } = useProjectAccess(JSON.stringify([citadelId, workspaceId, projectId]));
  // Everything under "tasks" is read again when a model of a review has done its part.
  const reviews = ["tasks", "project-reviews", identity] as const;
  return {
    current,
    keys: {
      changes: ["project-review-changes", identity],
      reviews,
      list: [...reviews, "list"],
      review: (reviewRunId: string) => [...reviews, "review", reviewRunId],
    },
  };
}

/**
 * Reading again after a first failure clears the error. What the person pressed to try again has to stay until there is
 * an answer.
 */
export function hasFailed({ data, error, isFetching, errorUpdateCount }: UseQueryResult<unknown>): boolean {
  return error !== null || (data === undefined && isFetching && errorUpdateCount > 0);
}

/**
 * Read again whenever the person comes back from the program they edit in. The folder is part of the key, so that
 * nothing is said about another one than the project has now.
 */
export function useProjectChanges(project: OpenProject, folder: string, enabled: boolean) {
  const { keys } = useReviewAccess(project);
  return useQuery({
    queryKey: [...keys.changes, folder],
    queryFn: ({ signal }) => fetchProjectChanges(project, signal),
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

/** Newest first. */
export function useProjectReviews(project: OpenProject, enabled: boolean) {
  const { keys } = useReviewAccess(project);
  return useQuery({
    queryKey: keys.list,
    queryFn: async ({ signal }) => (await fetchProjectReviews(project, signal)).items,
    enabled,
    staleTime: 0,
    refetchInterval: ({ state }) => (state.data?.some(isRunning) ? RUNNING_POLL_MS : false),
  });
}

export function useProjectReview(project: OpenProject, reviewRunId: string, enabled: boolean) {
  const { keys } = useReviewAccess(project);
  return useQuery({
    queryKey: keys.review(reviewRunId),
    queryFn: ({ signal }) => fetchProjectReview(project, reviewRunId, signal),
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: ({ state }) => (state.data && isRunning(state.data) ? RUNNING_POLL_MS : false),
  });
}

export function useStopReview(project: OpenProject) {
  const { keys } = useReviewAccess(project);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (reviewRunId: string) => {
      const review = await stopProjectReview(project, reviewRunId);
      // A read that began before the review ended would show it running.
      await client.cancelQueries({ queryKey: keys.reviews });
      client.setQueryData(keys.review(reviewRunId), review);
    },
    onSettled: () => void client.invalidateQueries({ queryKey: keys.reviews }),
  });
}

/** Starts a review and opens its page, unless the person has moved on in the meantime. */
export function useStartReview(project: OpenProject) {
  const { keys, current } = useReviewAccess(project);
  const client = useQueryClient();
  const { navigate } = useCockpitRoute();
  return useMutation({
    mutationFn: (input: ProjectReviewStartInput) => startProjectReview(project, input),
    onSuccess: (review) => {
      client.setQueryData(keys.review(review.reviewRunId), review);
      if (!current()) return;
      navigate(reviewHref(project.projectId, review.reviewRunId));
      restoreFocusAfterClose(null, null);
    },
    // A refusal can mean that another review was started, or that the folder changed.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: keys.list });
      void client.invalidateQueries({ queryKey: keys.changes });
    },
  });
}
