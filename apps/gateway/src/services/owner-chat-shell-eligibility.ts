import type { ToolAccessEvaluateRequest } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";
import { isUnattendedPermissionProfile } from "@goatcitadel/policy-engine";
import { isOutsideRootWriteEligible } from "./outside-root-write-eligibility.js";

export interface OwnerChatShellEligibilityDeps {
  storage: Pick<
    AsyncStorage,
    "chatDelegationSteps" | "chatSessionBindings" | "chatSessionMeta" | "sessionMutationAdmissions" | "sessions"
  >;
  /** The owner's "Shell commands in Chat" switch, read live. */
  isEnabled(): Promise<boolean>;
}

/**
 * Whether this request comes from the owner's own live Chat turn while shell commands in Chat are on. The turn's
 * stored admission says who started it, so a schedule, heartbeat, channel message, helper, phone companion or remote
 * peer never qualifies, whatever its request claims. Work GoatCitadel writes for itself, such as an orchestration
 * phase or a Prompt Lab run, is admitted as the operator but runs in a chat it created, so the chat must be one the
 * operator started. A failed lookup refuses.
 */
export async function isOwnerChatShellEligible(
  request: ToolAccessEvaluateRequest,
  deps: OwnerChatShellEligibilityDeps,
): Promise<boolean> {
  const { policyContext, workspaceId, sessionId } = request;
  const turnId = request.turnId ?? request.admittedTurnId;
  if (!turnId || !workspaceId || policyContext?.approvedCodeModeRunId) return false;
  const profileIds = [
    request.permissionProfileId,
    policyContext?.permissionProfileId,
    policyContext?.permissionProfile?.profileId,
  ];
  if (profileIds.some(isUnattendedPermissionProfile)) return false;
  try {
    if (!(await deps.isEnabled())) return false;
    // Rules out helpers, A2A peers and mesh nodes.
    if (!(await isOutsideRootWriteEligible(request, deps))) return false;
    const [binding, meta, sessions, admissions] = await Promise.all([
      deps.storage.chatSessionBindings.get(sessionId),
      deps.storage.chatSessionMeta.get(sessionId),
      deps.storage.sessions.listBySessionIds([sessionId]),
      deps.storage.sessionMutationAdmissions.listActive(workspaceId, sessionId),
    ]);
    if (binding?.transport === "integration") return false;
    if (meta?.origin !== "operator" || meta.workspaceId !== workspaceId) return false;
    if (sessions.get(sessionId)?.kind !== "dm") return false;
    return admissions.some(
      (admission) =>
        admission.turnId === turnId && admission.admissionKind === "turn_write" && admission.actorKind === "operator",
    );
  } catch {
    return false;
  }
}
