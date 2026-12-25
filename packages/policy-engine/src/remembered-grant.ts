import { createHash } from "node:crypto";
import {
  canonicalJsonString,
  HEARTBEAT_PERMISSION_PROFILE_ID,
  redactSecretText,
  rememberBindingFor,
  SCHEDULED_TURN_PERMISSION_PROFILE_ID,
  type ApprovalRememberFacts,
  type ApprovalRememberFloor,
  type ToolAccessEvaluateRequest,
  type ToolGrantRecord,
  type WardEffect,
} from "@goatcitadel/contracts";
import path from "node:path";
import { shellCommandAlwaysAsks } from "./sandbox/shell-always-ask.js";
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
  if (isUnrememberableCommand(request)) floors.add("risky_arguments");
  for (const code of evaluation.reasonCodes) {
    const floor = FLOOR_BY_REASON_CODE.get(code);
    if (floor) floors.add(floor);
  }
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
  if (isUnrememberableCommand(request)) return false;
  if (binding === "page_host" || binding === "search_hosts") return Boolean(grant.constraints?.allowedHosts?.length);
  if (binding === "arguments") return grant.argsSha256 === hashToolArgs(request.args);
  return true;
}

/** A shell command is remembered only with its resolved folder, and never when it is one that asks every time. */
function isUnrememberableCommand(request: ToolAccessEvaluateRequest): boolean {
  if (request.toolName !== "shell.exec") return false;
  const { command, cwd } = request.args ?? {};
  return (
    typeof command !== "string" || typeof cwd !== "string" || !path.isAbsolute(cwd) || shellCommandAlwaysAsks(command)
  );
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
  if (!request.turnId || profileIds.some(isUnattendedPermissionProfile)) floors.push("unattended");
  if (policyContext?.authActorSource === "a2a_peer" || policyContext?.authActorSource === "mesh_node") {
    floors.push("remote_peer");
  }
  const trust = resolveToolTrustLevel(request);
  if (trust === "untrusted_external" || trust === "mixed_untrusted") floors.push("untrusted_content");
  if (remoteHardened) floors.push("remote_hardened");
  return floors;
}

/** The profiles GoatCitadel uses when nobody is at the Chat. */
export function isUnattendedPermissionProfile(profileId: string | undefined): boolean {
  return (
    profileId === SCHEDULED_TURN_PERMISSION_PROFILE_ID ||
    profileId === HEARTBEAT_PERMISSION_PROFILE_ID ||
    profileId?.startsWith("scheduled-intersection:") === true
  );
}

/** The words of a shell command an approval may remember, so Settings can later name what the fingerprint covers. */
export function rememberedCommandFact(request: Pick<ToolAccessEvaluateRequest, "toolName" | "args">) {
  const { command, cwd } = request.args ?? {};
  if (request.toolName !== "shell.exec" || typeof command !== "string") return {};
  const redact = (value: string) => redactSecretText(value, { env: process.env }).value;
  return { rememberedCommand: { command: redact(command), ...(typeof cwd === "string" ? { cwd: redact(cwd) } : {}) } };
}
