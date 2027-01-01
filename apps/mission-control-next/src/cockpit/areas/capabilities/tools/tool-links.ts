import type { ToolGroupId } from "@goatcitadel/contracts";

/** The Tools tab, without a panel open. */
export const TOOLS_HREF = "/capabilities/tools";

/** The part of `?item=` that tells a tool group from a connector. */
export const TOOL_ITEM_PREFIX = "group:";

/** The address that opens one group's panel. */
export function toolGroupItemHref(groupId: ToolGroupId): string {
  return `${TOOLS_HREF}?item=${encodeURIComponent(`${TOOL_ITEM_PREFIX}${groupId}`)}`;
}

/** The start of `?item=` that names one built-in tool. The Tools tab opens the group it is in. */
export const TOOL_NAME_PREFIX = "tool:";

/**
 * The address of one tool, for startup code that moves old links: it leaves finding the group, and the list of every
 * tool that takes, to the Tools tab. Everything else links to the group itself with `toolHref`.
 */
export function toolItemHref(toolName: string): string {
  return `${TOOLS_HREF}?item=${encodeURIComponent(`${TOOL_NAME_PREFIX}${toolName}`)}`;
}

/** The tool name in a Library tool record id (`tool:<name>`). An id without the prefix is already a name. */
export function toolNameFromCapabilityId(capabilityId: string): string {
  return capabilityId.startsWith("tool:") ? capabilityId.slice("tool:".length) : capabilityId;
}

/** Where the detailed safety rules live, for the pointer under the tool list. */
export const SAFETY_RULES_HREF = "/settings/safety#permission-profile";
