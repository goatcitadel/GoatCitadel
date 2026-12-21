import type { ComposerPaletteItem } from "./composer-palette.js";
import type { BuildSourcesInput } from "./composer-palette-source-types.js";

export type ComposerPaletteCommandInput = Pick<
  BuildSourcesInput,
  "commandCatalog" | "inlineCommandSuggestions" | "workspaceExplorerAvailable"
>;

/** Commands depend on the current draft and are ready before any context sources load. */
export function buildComposerPaletteCommands(input: ComposerPaletteCommandInput): ComposerPaletteItem[] {
  const specific: ComposerPaletteItem[] = input.inlineCommandSuggestions
    .filter((entry) => entry.command.startsWith("/"))
    .map((entry) => ({
      ...entry,
      source: "commands" as const,
      sourceLabel: entry.sourceLabel ?? "Command",
      availabilityLabel: entry.availabilityLabel ?? "Available",
      action: entry.action ?? ({ type: "insert_command", value: entry.applyValue } as const),
    }));
  const seen = new Set(specific.map((entry) => entry.command));
  const catalog: ComposerPaletteItem[] = input.commandCatalog
    .filter((entry) => !seen.has(entry.command))
    .map((entry) => ({
      key: `command-${entry.usage}`,
      command: entry.command,
      description: entry.description,
      applyValue: entry.command,
      source: "commands",
      sourceLabel: "Command",
      availabilityLabel: "Available",
      action: { type: "insert_command", value: entry.command },
      keywords: [entry.usage],
    }));
  const explorer: ComposerPaletteItem[] = input.workspaceExplorerAvailable
    ? [
        {
          key: "workspace-explorer",
          command: "Explore workspace",
          description: "Run the current draft as one governed, read-only workspace exploration.",
          applyValue: "",
          source: "commands",
          sourceLabel: "Workspace explorer",
          availabilityLabel: "Read-only delegated scope",
          action: { type: "explore_workspace" },
          keywords: ["workspace", "explore", "read-only", "files"],
        },
      ]
    : [];
  return [...explorer, ...specific, ...catalog];
}
