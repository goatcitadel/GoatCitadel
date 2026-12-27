import type { ChannelPlanReviewHandoff } from "@goatcitadel/contracts";

/** Apart from channel-plan-handoff because reading an address at startup needs only these. */
export function validNavigationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(value);
}

export function validHandoff(handoff: ChannelPlanReviewHandoff): boolean {
  return (
    validNavigationId(handoff.workspaceId) &&
    validNavigationId(handoff.planId) &&
    validNavigationId(handoff.draftId) &&
    Number.isSafeInteger(handoff.reviewedRevision) &&
    handoff.reviewedRevision > 0
  );
}

export function channelPlanReviewRouteFields(handoff: ChannelPlanReviewHandoff) {
  if (!validHandoff(handoff)) throw new Error("Invalid channel plan handoff.");
  return {
    channelPlan: handoff.planId,
    channelDraft: handoff.draftId,
    channelRevision: handoff.reviewedRevision,
    channelWorkspace: handoff.workspaceId,
  };
}
export function channelPlanReviewSearch(handoff: ChannelPlanReviewHandoff): string {
  const fields = channelPlanReviewRouteFields(handoff);
  return "?" + new URLSearchParams({ ...fields, channelRevision: String(fields.channelRevision) });
}

export function readChannelPlanReviewHandoff(search: string): ChannelPlanReviewHandoff | null {
  const params = new URLSearchParams(search);
  const keys = ["channelPlan", "channelDraft", "channelRevision", "channelWorkspace"];
  if (keys.some((key) => params.getAll(key).length !== 1)) return null;
  const revision = params.get("channelRevision") ?? "";
  if (!/^[1-9][0-9]*$/.test(revision)) return null;
  const handoff = {
    workspaceId: params.get("channelWorkspace") ?? "",
    planId: params.get("channelPlan") ?? "",
    reviewedRevision: Number(revision),
    draftId: params.get("channelDraft") ?? "",
  };
  return validHandoff(handoff) ? handoff : null;
}

/** Preserve a valid workspace handoff while Chat publishes a canonical session selection. */
export function preserveChannelPlanReviewHref(destination: string, search: string, workspaceId: string): string {
  const handoff = readChannelPlanReviewHandoff(search);
  if (!handoff || handoff.workspaceId !== workspaceId) return destination;
  const url = new URL(destination, "http://goatcitadel.local");
  if (url.origin !== "http://goatcitadel.local" || url.pathname !== "/chat")
    throw new Error("Channel review selection stays in Chat.");
  for (const [key, value] of new URLSearchParams(channelPlanReviewSearch(handoff))) url.searchParams.set(key, value);
  return url.pathname + url.search + url.hash;
}
