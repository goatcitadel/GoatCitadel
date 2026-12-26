import type {
  ResearchSearchRequest,
  ResearchSearchResponse,
  ToolInvokeRequest,
  ToolPolicyConfig,
} from "@goatcitadel/contracts";
import { isSensitiveOfficialSearchQuery } from "../research-search-official-providers.js";
import { assertToolWritePath, type ToolWriteIntent } from "../sandbox/tool-write-gate.js";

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
  /** The files this call is about to change, as resolved absolute paths. */
  noteFileChange?: (request: ToolInvokeRequest, paths: string[]) => void;
}

const WRITE_TARGETS: Readonly<Record<string, readonly (readonly [argument: string, intent: ToolWriteIntent])[]>> = {
  "fs.write": [["path", "write"]],
  "fs.patch": [["path", "write"]],
  "fs.copy": [["to", "write"]],
  "fs.move": [
    ["from", "delete"],
    ["to", "write"],
  ],
  "fs.delete": [["path", "delete"]],
};

/** Tells the Gateway what an admitted call looks up or changes, just before it runs. */
export function noteChatWork(
  request: ToolInvokeRequest,
  sandbox: ToolPolicyConfig["sandbox"],
  hooks: ChatWorkHooks,
): void {
  if (request.toolName === "browser.search") {
    const { query } = request.args;
    if (typeof query === "string" && !isSensitiveOfficialSearchQuery(query)) hooks.noteWebSearch?.(request, query);
    return;
  }
  const targets = WRITE_TARGETS[request.toolName];
  if (!targets || !hooks.noteFileChange) return;
  const paths: string[] = [];
  for (const [argument, intent] of targets) {
    const target = request.args[argument];
    if (typeof target !== "string" || !target) return;
    try {
      paths.push(assertToolWritePath(target, sandbox, intent));
    } catch {
      // The tool runs the same check and refuses the call with its own message.
      return;
    }
  }
  hooks.noteFileChange(request, paths);
}
