import { projectManagedFileToolArgs, projectManagedFileToolResult } from "./managed-project-files.js";
import { isObsidianTool } from "./obsidian-tools.js";

type ToolRecord = Record<string, unknown>;

/** Which notes a call touched, and counts. What a note says and the words looked for stay in the chat that used them. */
const OBSIDIAN_EVIDENCE_KEYS: ReadonlySet<string> = new Set([
  "note",
  "limit",
  "createsNote",
  "created",
  "alreadyAdded",
  "modifiedAt",
  "truncated",
  "totalMatches",
  "notesSearched",
]);

/** The arguments that audit records, evidence and error hooks keep. Text from your own files and notes stays out. */
export function projectToolArgsForEvidence(toolName: string, args: ToolRecord): ToolRecord {
  return isObsidianTool(toolName) ? pickObsidianEvidence(args) : projectManagedFileToolArgs(toolName, args);
}

/** The result that audit records and evidence keep. */
export function projectToolResultForEvidence(toolName: string, result: ToolRecord): ToolRecord {
  if (!isObsidianTool(toolName)) return projectManagedFileToolResult(toolName, result);
  const { results } = result;
  return {
    ...pickObsidianEvidence(result),
    ...(Array.isArray(results) ? { notes: results.map((match: ToolRecord) => match.note) } : {}),
  };
}

function pickObsidianEvidence(record: ToolRecord): ToolRecord {
  return Object.fromEntries(Object.entries(record).filter(([key]) => OBSIDIAN_EVIDENCE_KEYS.has(key)));
}
