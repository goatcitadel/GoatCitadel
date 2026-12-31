import { toolGroupForTool, type ToolGroupId } from "@goatcitadel/contracts";

/** The Tools tab, without a panel open. */
export const TOOLS_HREF = "/capabilities/tools";

/** The part of `?item=` that tells a tool group from a connector. */
export const TOOL_ITEM_PREFIX = "group:";

/** The address that opens one group's panel. */
export function toolGroupItemHref(groupId: ToolGroupId): string {
  return `${TOOLS_HREF}?item=${encodeURIComponent(`${TOOL_ITEM_PREFIX}${groupId}`)}`;
}

/** The address of the group panel a built-in tool is in, or of the Tools tab for a tool in no group (a connector's). */
export function toolHref(toolName: string): string {
  const group = toolGroupForTool(toolName);
  return group ? toolGroupItemHref(group.id) : TOOLS_HREF;
}

/** The tool name in a Library tool record id (`tool:<name>`). An id without the prefix is already a name. */
export function toolNameFromCapabilityId(capabilityId: string): string {
  return capabilityId.startsWith("tool:") ? capabilityId.slice("tool:".length) : capabilityId;
}

/** Where the detailed safety rules live, for the pointer under the tool list. */
export const SAFETY_RULES_HREF = "/settings/safety#permission-profile";
