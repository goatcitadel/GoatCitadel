/** Which replies "Check finished work" compares with their request. Every other reply ends as it always did. */
import type { AsyncStorage } from "@goatcitadel/storage";
import type { ChatTurnAgentRunnerInput } from "./chat-turn-agent-runner.js";
import { isGoalStepTurn } from "./chat-goal-run-messages.js";
import { buildCodeModeRequestTurnShape, isCodeModeRequestTurnShapeEligible } from "./code-mode-request-eligibility.js";

export interface CheckedReplyDeps {
  readonly storage: {
    readonly chatMessages: Pick<AsyncStorage["chatMessages"], "get">;
    readonly chatSideChats: Pick<AsyncStorage["chatSideChats"], "getByChildSession">;
    readonly chatSessionMeta: Pick<AsyncStorage["chatSessionMeta"], "get">;
  };
  /** Settings › Advanced › Features. Without it nothing is compared. */
  readonly chatFinishedWorkCheckV1Enabled?: () => Promise<boolean>;
}

export type CheckedReplyFields = Pick<
  ChatTurnAgentRunnerInput,
  | "sessionId"
  | "turnId"
  | "userMessageId"
  | "mode"
  | "toolAutonomy"
  | "policyRunId"
  | "normalizationProfile"
  | "executionProfile"
  | "planningMode"
  | "naturalMemoryReviewOnly"
  | "parentDelegationStepId"
  | "permissionProfileId"
  | "authActorSource"
  | "policyContext"
> & { readonly serverOnlyPosture?: unknown };

/** A person's own Chat message in a saved reply. A goal step decides for itself whether the goal is reached. */
export async function isCheckedReply(deps: CheckedReplyDeps, reply: CheckedReplyFields): Promise<boolean> {
  if (
    !reply.policyRunId ||
    reply.toolAutonomy === "manual" ||
    (reply.normalizationProfile ?? "live") !== "live" ||
    reply.executionProfile === "quick_web" ||
    reply.planningMode === "advisory" ||
    reply.naturalMemoryReviewOnly ||
    isGoalStepTurn(reply.turnId, reply.userMessageId) ||
    !isCodeModeRequestTurnShapeEligible(buildCodeModeRequestTurnShape(reply)) ||
    !(await deps.chatFinishedWorkCheckV1Enabled?.())
  ) {
    return false;
  }
  const message = await deps.storage.chatMessages.get(reply.userMessageId);
  if (message?.role !== "user" || message.sourceAuthority !== "operator") return false;
  if (await deps.storage.chatSideChats.getByChildSession(reply.sessionId)) return false;
  const origin = (await deps.storage.chatSessionMeta.get(reply.sessionId))?.origin;
  return origin === undefined || origin === "operator";
}
