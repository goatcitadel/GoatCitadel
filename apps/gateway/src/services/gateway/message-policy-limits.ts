import { carryAgentToolCeiling, type ToolPolicyActorContext } from "@goatcitadel/contracts";

/**
 * Puts a message's own limits back on its freshly resolved tool policy: its web access choice, its agent's tool
 * limits and the agent whose own notes it may use. The policy engine reads a missing web access choice as full access, so losing either one would widen access.
 */
export function keepMessagePolicyLimits(
  resolved: ToolPolicyActorContext,
  existing: { fullWebAccess?: unknown; agentCeiling?: unknown; memoryOwnerAgentId?: unknown } | undefined,
): ToolPolicyActorContext {
  const { fullWebAccess, memoryOwnerAgentId } = existing ?? {};
  return carryAgentToolCeiling(
    {
      ...resolved,
      ...(typeof fullWebAccess === "boolean" ? { fullWebAccess } : {}),
      ...(typeof memoryOwnerAgentId === "string" ? { memoryOwnerAgentId } : {}),
    },
    existing,
  );
}
