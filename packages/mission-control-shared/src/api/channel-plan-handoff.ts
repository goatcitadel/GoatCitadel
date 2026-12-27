import type { ChangePlanRecord, ChannelPlanReviewHandoff } from "@goatcitadel/contracts";
import { channelPlanReviewSearch, validHandoff, validNavigationId } from "./channel-plan-navigation.js";

export {
  channelPlanReviewRouteFields,
  channelPlanReviewSearch,
  preserveChannelPlanReviewHref,
  readChannelPlanReviewHandoff,
  validNavigationId,
} from "./channel-plan-navigation.js";

export function createChannelPlanReviewHandoff(plan: ChangePlanRecord): ChannelPlanReviewHandoff {
  if (
    plan.request.kind !== "channel_connection" ||
    !plan.request.draftId ||
    plan.origin.sessionId ||
    plan.origin.surface !== "settings" ||
    plan.target.ownerId !== "channel_setup_draft" ||
    plan.target.resourceId !== plan.request.draftId
  ) {
    throw new Error("This is not a workspace channel setup plan.");
  }
  const handoff = {
    workspaceId: plan.origin.workspaceId,
    planId: plan.planId,
    reviewedRevision: plan.revision,
    draftId: plan.request.draftId,
  };
  if (!validHandoff(handoff)) throw new Error("The channel setup plan has invalid navigation identifiers.");
  return handoff;
}
export function channelPlanReviewHref(handoff: ChannelPlanReviewHandoff): string {
  return "/chat" + channelPlanReviewSearch(handoff);
}
export function assertChannelPlanReviewBinding(plan: ChangePlanRecord, handoff: ChannelPlanReviewHandoff): void {
  const canonical = createChannelPlanReviewHandoff(plan);
  if (
    canonical.workspaceId !== handoff.workspaceId ||
    canonical.planId !== handoff.planId ||
    canonical.draftId !== handoff.draftId
  ) {
    throw new Error("This plan does not match the requested workspace and channel draft.");
  }
}
/** Return destinations are derived exclusively from the canonical channel plan. */
export function channelPlanReturnHref(plan: ChangePlanRecord): string {
  const handoff = createChannelPlanReviewHandoff(plan);
  const params = new URLSearchParams({
    channelPlan: handoff.planId,
    channelDraft: handoff.draftId,
    channelWorkspace: handoff.workspaceId,
  });
  const connection = plan.evidenceRefs
    .find((ref) => ref.startsWith("channel-connection:"))
    ?.slice("channel-connection:".length);
  if (connection && validNavigationId(connection)) params.set("channelConnection", connection);
  return "/settings/channels?" + params;
}
