import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  HEARTBEAT_PERMISSION_PROFILE_ID,
  rememberBindingFor,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ApprovalRememberFacts,
  type ApprovalRememberFloor,
  type ToolAccessEvaluateRequest,
  type ToolGrantRecord,
  type WardEffect,
} from "@goatcitadel/contracts";
import { resolveToolTrustLevel } from "./tool-security.js";

const FLOOR_BY_REASON_CODE: ReadonlyMap<string, ApprovalRememberFloor> = new Map([
  ["shell_risky_requires_approval", "risky_arguments"],
  ["argument_risky_requires_approval", "risky_arguments"],
  ["outside_roots_read_requires_approval", "outside_root"],
  ["outside_root_write_requires_approval", "outside_root"],
  ["chat_auto_explicit_review", "gateway_review"],
]);

export function hashToolArgs(args: Record<string, unknown> | undefined): string {
  return createHash("sha256")
    .update(canonicalJsonString(args ?? {}))
    .digest("hex");
}

/**
 * What the classifier needs to know about a request, recorded when its approval is raised.
 * Undefined for tools that can never be remembered.
 */
export function buildApprovalRememberFacts(
  request: ToolAccessEvaluateRequest,
  evaluation: { reasonCodes: readonly string[]; wardEffect?: WardEffect; permissionProfileId?: string },
  context: { remoteHardened: boolean; readsOutsideRoots: boolean; hosts: readonly string[] },
): ApprovalRememberFacts | undefined {
  const binding = rememberBindingFor(request.toolName);
  if (!binding) return undefined;
  const floors = new Set<ApprovalRememberFloor>(
    originFloors(request, evaluation.permissionProfileId, context.remoteHardened),
  );
  if (evaluation.wardEffect && evaluation.wardEffect !== "allow") floors.add("ward");
  if (context.readsOutsideRoots) floors.add("outside_root");
  for (const code of evaluation.reasonCodes) {
    const floor = FLOOR_BY_REASON_CODE.get(code);
    if (floor) floors.add(floor);
  }
  // Content read earlier in the turn may have chosen this request, so it is not a choice to remember.
  const trust = resolveToolTrustLevel(request);
  if (trust === "untrusted_external" || trust === "mixed_untrusted") floors.add("untrusted_content");
  // A URL can name the host "*", which host matching reads as every site.
  const exactHosts = context.hosts.every((host) => host.length > 0 && !/[*\s]/u.test(host));
  return {
    floors: [...floors],
    ...((binding === "page_host" || binding === "search_hosts") && context.hosts.length > 0 && exactHosts
      ? { hosts: [...new Set(context.hosts)].sort() }
      : {}),
    ...(binding === "arguments" ? { argsSha256: hashToolArgs(request.args) } : {}),
  };
}

/** Folder and Google read grants also name their approval, but keep their own stricter matching. */
export function isRememberedGrant(grant: ToolGrantRecord): boolean {
  return Boolean(grant.sourceApprovalId && !grant.constraints?.writeRoots && !grant.constraints?.googleRead);
}

/**
 * Whether a remembered approval may cover this request. When it may not, the grant is skipped and the
 * operator is asked again. Hosts are checked afterwards, with the grant's other constraints.
 */
export function rememberedGrantApplies(
  grant: ToolGrantRecord,
  request: ToolAccessEvaluateRequest,
  context: { permissionProfileId?: string; remoteHardened: boolean; readsOutsideRoots: boolean },
): boolean {
  const binding = rememberBindingFor(request.toolName);
  if (!binding || grant.toolPattern !== request.toolName || context.readsOutsideRoots) return false;
  if (originFloors(request, context.permissionProfileId, context.remoteHardened).length > 0) return false;
  if (binding === "page_host" || binding === "search_hosts") return Boolean(grant.constraints?.allowedHosts?.length);
  if (binding === "arguments") return grant.argsSha256 === hashToolArgs(request.args);
  return true;
}

/** Floors set by who is asking. These apply when a grant is used as well as when it is made. */
function originFloors(
  request: ToolAccessEvaluateRequest,
  evaluatedProfileId: string | undefined,
  remoteHardened: boolean,
): ApprovalRememberFloor[] {
  const { policyContext } = request;
  const profileIds = [
    evaluatedProfileId,
    request.permissionProfileId,
    policyContext?.permissionProfileId,
    policyContext?.permissionProfile?.profileId,
  ];
  const floors: ApprovalRememberFloor[] = [];
  // Only a Chat turn carries a turn id, and only the Gateway can set one. Proactive runs can use the
  // operator's own profile in the same Chat, so a profile check alone would let them through.
  if (!request.turnId || profileIds.some(isUnattendedProfile)) floors.push("unattended");
  if (policyContext?.authActorSource === "a2a_peer" || policyContext?.authActorSource === "mesh_node") {
    floors.push("remote_peer");
  }
  if (policyContext?.sourceTrustLevel === "untrusted_external") floors.push("untrusted_content");
  if (remoteHardened) floors.push("remote_hardened");
  return floors;
}

function isUnattendedProfile(profileId: string | undefined): boolean {
  return (
    profileId === SCHEDULED_TURN_PERMISSION_PROFILE_ID ||
    profileId === HEARTBEAT_PERMISSION_PROFILE_ID ||
    profileId?.startsWith("scheduled-intersection:") === true
  );
}
