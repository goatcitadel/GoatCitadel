import { statSync } from "node:fs";
import type {
  ResearchSearchRequest,
  ResearchSearchResponse,
  ToolInvokeRequest,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { isSensitiveOfficialSearchQuery } from "../research-search-official-providers.js";
import { assertToolWritePath } from "../sandbox/tool-write-gate.js";
import { extractWritePathCandidates } from "../write-path-candidates.js";

/** An official web search that another chat may be running at this moment. */
export interface ShareableOfficialSearch {
  request: ToolInvokeRequest;
  search: ResearchSearchRequest & Required<Pick<ResearchSearchRequest, "mode" | "providers" | "maxResults">>;
  /** Asks the providers. */
  run: () => Promise<ResearchSearchResponse>;
  /** Throws when this chat may no longer make this search. Ask again after any wait. */
  assertStillAllowed: () => Promise<void>;
  /** Whether this chat has a key for each provider that gave this answer. A search of its own says which one is missing. */
  hasKeysFor: (answer: ResearchSearchResponse) => Promise<boolean>;
}

/** What the Gateway learns about running chats, so that two of them can notice each other. None of it blocks a call. */
export interface ChatWorkHooks {
  /** Runs the search, or hands over the answer to the same search that another chat is running. */
  shareOfficialSearch?: (search: ShareableOfficialSearch) => Promise<ResearchSearchResponse>;
  noteWebSearch?: (request: ToolInvokeRequest, query: string) => void;
  /** The files this call is about to change, as resolved absolute paths. A folder is never among them. */
  noteFileChange?: (request: ToolInvokeRequest, paths: string[]) => void;
  /** The file this call is about to change among those that GoatCitadel keeps for the chat's project, by its name there. */
  noteProjectFileChange?: (request: ToolInvokeRequest, name: string) => void;
}

/** Tells the Gateway what an admitted call looks up or changes, just before it runs. */
export function noteChatWork(
  request: ToolInvokeRequest,
  sandbox: ToolPolicyConfig["sandbox"],
  hooks: ChatWorkHooks,
): void {
  const { toolName, args } = request;
  if (toolName === "browser.search") {
    const { query } = args;
    if (typeof query === "string" && !isSensitiveOfficialSearchQuery(query)) hooks.noteWebSearch?.(request, query);
    return;
  }
  if (toolName === "project.files.save" || toolName === "project.files.delete") {
    if (typeof args.path === "string") hooks.noteProjectFileChange?.(request, args.path);
    return;
  }
  if (!hooks.noteFileChange) return;
  const files = changedFiles(request, sandbox);
  if (files.length > 0) hooks.noteFileChange(request, files);
}

function changedFiles({ toolName, args }: ToolInvokeRequest, sandbox: ToolPolicyConfig["sandbox"]): string[] {
  // A move changes two files. Every other tool uses only the first path it is given.
  const count = toolName === "fs.move" ? 2 : 1;
  const targets = extractWritePathCandidates({ toolName, args }).slice(0, count);
  if (targets.length < count) return [];
  try {
    const changed = targets.map(({ path, intent }) => ({
      path: assertToolWritePath(path, sandbox, intent),
      mustExist: intent === "delete",
    }));
    const copied = toolName === "fs.copy" ? [{ path: String(args.from).trim(), mustExist: true }] : [];
    return [...changed, ...copied].every(isFile) ? changed.map(({ path }) => path) : [];
  } catch {
    // The tool runs the same check and refuses the call with its own message.
    return [];
  }
}

/** What is gone may have been a folder, and a call that needs it to be there fails. */
function isFile({ path, mustExist }: { path: string; mustExist: boolean }): boolean {
  const found = statSync(path, { throwIfNoEntry: false });
  return found ? found.isFile() : !mustExist;
}
