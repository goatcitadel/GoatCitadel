import { carryAgentToolCeiling, type ToolPolicyActorContext } from "@goatcitadel/contracts";

/**
 * Puts a message's own limits back on its freshly resolved tool policy: its web access choice and its agent's tool
 * limits. The policy engine reads a missing web access choice as full access, so losing either one would widen access.
 */
export function keepMessagePolicyLimits(
  resolved: ToolPolicyActorContext,
  existing: { fullWebAccess?: unknown; agentCeiling?: unknown } | undefined,
): ToolPolicyActorContext {
  const fullWebAccess = existing?.fullWebAccess;
  return carryAgentToolCeiling(
    typeof fullWebAccess === "boolean" ? { ...resolved, fullWebAccess } : resolved,
    existing,
  );
}
