/** What Chat can do with the Obsidian vault connected under Capabilities › Connectors. */
export const OBSIDIAN_TOOL_NAMES = ["obsidian.search", "obsidian.read", "obsidian.append"] as const;

export type ObsidianToolName = (typeof OBSIDIAN_TOOL_NAMES)[number];

export function isObsidianTool(toolName: string): toolName is ObsidianToolName {
  return (OBSIDIAN_TOOL_NAMES as readonly string[]).includes(toolName);
}
