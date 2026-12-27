import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReviewFindingAction, ReviewFindingRecord, ReviewRunRecord } from "@goatcitadel/contracts";
import { getGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { createChatSession } from "@goatcitadel/mission-control-shared/api/client";
import { changeProjectReviewFinding } from "@goatcitadel/mission-control-shared/api/project-code-reviews";
import { useCockpitRoute } from "../../../app/use-cockpit-route";
import { describeFixRequest, fixConversationTitle, openMessageBox, putInMessageBox } from "./fix-request";
import { useReviewAccess, type OpenProject } from "./review-queries";

export type FindingStep = Exclude<ReviewFindingAction, { kind: "request-fix" }> | { kind: "fix" };

/**
 * What the person can do with one finding. `onChanged` hears of a change right before the page shows it, and also of a
 * refused one, after which the page shows how the finding really stands.
 */
export function useFindingActions(
  project: OpenProject,
  finding: ReviewFindingRecord,
  onChanged: (finding: ReviewFindingRecord) => void,
) {
  const { findingId, reviewRunId } = finding;
  const { keys, current } = useReviewAccess(project);
  const client = useQueryClient();
  const { navigate } = useCockpitRoute();
  // Kept when the request could not be noted, so that asking again doesn't leave a second conversation behind.
  const conversation = useRef<string>(undefined);

  const save = async (action: ReviewFindingAction) => {
    const changed = await changeProjectReviewFinding(project, reviewRunId, findingId, action);
    // A read that began before the change would show the finding as it was.
    await client.cancelQueries({ queryKey: keys.review(reviewRunId) });
    if (action.kind !== "request-fix") onChanged(finding);
    client.setQueryData<ReviewRunRecord>(
      keys.review(reviewRunId),
      (review) =>
        review && {
          ...review,
          findings: review.findings.map((other) => (other.findingId === findingId ? changed : other)),
        },
    );
  };

  const { mutate, isPending, variables, error } = useMutation({
    mutationFn: async (step: FindingStep) => {
      if (step.kind !== "fix") return await save(step);
      const caller = getGatewayCallerScope();
      const sessionId = (conversation.current ??= finding.fixSessionId ?? (await openConversation(project, finding)));
      const request = describeFixRequest(finding);
      const saved = await putInMessageBox(project.workspaceId, sessionId, request, caller);
      // What follows would be done in the name of whoever has signed in since.
      if (getGatewayCallerScope() !== caller) return;
      if (finding.status === "open") await save({ kind: "request-fix", sessionId });
      if (!current()) return;
      navigate(conversationHref(project, sessionId));
      openMessageBox(sessionId, saved ? request : undefined);
    },
    onError: () => onChanged(finding),
    onSettled: () => void client.invalidateQueries({ queryKey: keys.reviews }),
  });
  return { act: mutate, busy: isPending ? variables.kind : undefined, error };
}

export function conversationHref({ projectId }: OpenProject, sessionId: string): string {
  return `/chat?${new URLSearchParams({ sessionId, projectId })}`;
}

async function openConversation({ projectId, workspaceId, citadelId }: OpenProject, finding: ReviewFindingRecord) {
  const session = await createChatSession(
    {
      workspaceId,
      citadelId,
      projectId,
      mode: "chat",
      origin: "operator",
      title: fixConversationTitle(finding),
      tags: ["code-review"],
    },
    { originSurface: "chat" },
  );
  if (session.workspaceId !== workspaceId || session.projectId !== projectId) {
    throw new Error("The new conversation isn't in this project. Try again.");
  }
  return session.sessionId;
}
