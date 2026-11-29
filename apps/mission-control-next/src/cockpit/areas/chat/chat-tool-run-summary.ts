// After hermes-agent's run-summary (https://github.com/nousresearch/hermes-agent, MIT, Copyright (c) 2025 Nous
// Research), keyed to GoatCitadel's own tool names and argument shapes.
import { isWebSearchNativeEngine, type ChatToolRunRecord, type ChatTurnLifecycleStatus } from "@goatcitadel/contracts";
import { isFailedCodeModeRequest } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-failure";
import { projectChatToolEffectTruth } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-effect-truth";
import { ENGINE_LABELS } from "../settings/web-search-state";
import { summarizeShellCommand } from "./summarize-shell-command";

type ToolCategory = "edit" | "explore" | "search" | "read" | "interact" | "run" | "create" | "send" | "other";

/** Clause order is fixed, so the same turn always reads the same way. */
const CATEGORY_ORDER: readonly ToolCategory[] = [
  "edit",
  "explore",
  "search",
  "read",
  "interact",
  "run",
  "create",
  "send",
  "other",
];

type CategoryCopy = { noun: [string, string]; base: string; past: string; present: string };

const CATEGORY_COPY: Record<ToolCategory, CategoryCopy> = {
  edit: { noun: ["file", "files"], base: "change", past: "Changed", present: "Changing" },
  explore: { noun: ["file", "files"], base: "explore", past: "Explored", present: "Exploring" },
  search: { noun: ["search", "searches"], base: "search for", past: "Searched", present: "Searching" },
  read: { noun: ["page", "pages"], base: "read", past: "Read", present: "Reading" },
  interact: { noun: ["browser action", "browser actions"], base: "perform", past: "Performed", present: "Performing" },
  run: { noun: ["command", "commands"], base: "run", past: "Ran", present: "Running" },
  create: { noun: ["document", "documents"], base: "create", past: "Created", present: "Creating" },
  send: { noun: ["message", "messages"], base: "send", past: "Sent", present: "Sending" },
  other: { noun: ["tool", "tools"], base: "use", past: "Used", present: "Using" },
};

/**
 * What the summary may say happened. Only an executed call is described as done; a call in progress as happening;
 * anything else (failed, blocked, waiting on approval, or left unfinished by a settled turn) as not having happened.
 * For calls whose whole point is an outside effect (edits, sends, creates), recorded effect truth wins over status:
 * an uncertain effect reads "may have", and an executed call that recorded no effect reads as tried. A row with no
 * effect record keeps its executed status as the evidence, as older rows carry none. A Code Mode request whose code
 * failed settles as executed too, and reads as tried.
 */
type Outcome = "done" | "running" | "uncertain" | "awaiting" | "tried";
const OUTCOME_ORDER: readonly Outcome[] = ["done", "running", "uncertain", "awaiting", "tried"];
const EFFECT_CATEGORIES: ReadonlySet<ToolCategory> = new Set(["edit", "send", "create"]);

/**
 * Work is in progress in the turn itself: it is queued, running or waiting on a tool. A turn parked on the operator
 * (another approval, an answer to a question) is not working, and nothing there is about to arrive on its own.
 */
export function isTurnWorkingStatus(status: ChatTurnLifecycleStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting_for_tool";
}

/**
 * An approved call the Gateway has settled as executed, whose effect receipt has not been recorded yet, while the turn
 * is still working (see isTurnWorkingStatus). The Gateway's record stays as it is ("outcome uncertain"); this only says
 * the turn is not over, so the row does not read as a final uncertain result. Once the turn is no longer working, or
 * is waiting on the operator, the recorded state shows.
 */
export function isAwaitingApprovedReceipt(run: ChatToolRunRecord, working: boolean): boolean {
  return (
    working &&
    Boolean(run.approvalId) &&
    run.status === "executed" &&
    run.effectOutcomeKind === "uncertain" &&
    run.effectEvidence?.reason === "completed_without_canonical_effect_receipt"
  );
}

function outcomeOf(run: ChatToolRunRecord, live: boolean, working: boolean): Outcome {
  if (run.status === "started" && live) return "running";
  if (isAwaitingApprovedReceipt(run, working)) return "running";
  if (EFFECT_CATEGORIES.has(toolCategory(run.toolName)) && projectChatToolEffectTruth(run)?.tone === "uncertain") {
    return "uncertain";
  }
  if (run.status === "executed") {
    if (isFailedCodeModeRequest(run)) return "tried";
    return EFFECT_CATEGORIES.has(toolCategory(run.toolName)) && run.effectOutcomeKind === "none" ? "tried" : "done";
  }
  return run.status === "approval_required" ? "awaiting" : "tried";
}

function verbFor(copy: CategoryCopy, outcome: Outcome): string {
  if (outcome === "done") return copy.past;
  if (outcome === "running") return copy.present;
  if (outcome === "uncertain") return `May have ${copy.past.toLowerCase()}`;
  return outcome === "awaiting" ? `Awaiting approval to ${copy.base}` : `Tried to ${copy.base}`;
}

const TOOL_CATEGORY: Record<string, ToolCategory> = {
  "fs.write": "edit",
  "fs.patch": "edit",
  "fs.copy": "edit",
  "fs.move": "edit",
  "fs.delete": "edit",
  "fs.read": "explore",
  "fs.list": "explore",
  "fs.stat": "explore",
  "file.find": "explore",
  "file.read_range": "explore",
  "code.search": "explore",
  "code.search_files": "explore",
  "browser.search": "search",
  "memory.search": "search",
  "docs.search": "search",
  "session.search": "search",
  "capabilities.search": "search",
  "browser.navigate": "read",
  "browser.extract": "read",
  "http.get": "read",
  "shell.exec": "run",
  "shell.exec_background": "run",
  "tests.run": "run",
  "lint.run": "run",
  "build.run": "run",
  "documents.create": "create",
  "presentations.create": "create",
  "artifacts.create": "create",
};

const SEND_TOOL = /^(?:channel|discord|slack|telegram|teams|mattermost|whatsapp|line|zalo|gmail|smtp|webhook)\.send$/;

function toolCategory(toolName: string | undefined): ToolCategory {
  // A malformed record from the wire still reads as a plain tool rather than breaking the turn.
  if (typeof toolName !== "string") return "other";
  if (TOOL_CATEGORY[toolName]) return TOOL_CATEGORY[toolName];
  if (SEND_TOOL.test(toolName)) return "send";
  return toolName.startsWith("browser.") ? "interact" : "other";
}

function stringArg(args: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

const fileName = (path: string): string =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.host : "";
  } catch {
    return "";
  }
}

function shorten(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

export type ToolRunTarget = { label: string; full: string; kind: "file" | "command" | "query" | "host" };

/**
 * What one tool call acted on, as its row names it: a file name, the command that matters, a quoted query, or a
 * host. `full` keeps the whole value for a tooltip. Undefined when the call's arguments name nothing readable.
 */
export function toolRunTarget(run: Pick<ChatToolRunRecord, "toolName" | "args">): ToolRunTarget | undefined {
  const args = run.args;
  const category = toolCategory(run.toolName);
  if (run.toolName === "shell.exec" || run.toolName === "shell.exec_background") {
    const command = stringArg(args, "command");
    return command ? { label: shorten(summarizeShellCommand(command), 60), full: command, kind: "command" } : undefined;
  }
  if (category === "search" || run.toolName === "code.search" || run.toolName === "code.search_files") {
    const query = stringArg(args, "query");
    return query ? { label: `“${shorten(query, 48)}”`, full: query, kind: "query" } : undefined;
  }
  if (run.toolName === "file.find") {
    const pattern = stringArg(args, "pattern");
    return pattern ? { label: `“${shorten(pattern, 48)}”`, full: pattern, kind: "query" } : undefined;
  }
  if (category === "read" || run.toolName === "browser.interact") {
    const url = stringArg(args, "url");
    const host = hostOf(url);
    return host ? { label: host, full: url, kind: "host" } : undefined;
  }
  if (category === "edit" || category === "explore") {
    const path = stringArg(args, "path", "from");
    return path ? { label: fileName(path), full: path, kind: "file" } : undefined;
  }
  return undefined;
}

function clause(category: ToolCategory, outcome: Outcome, runs: ChatToolRunRecord[]): string {
  const copy = CATEGORY_COPY[category];
  const verb = verbFor(copy, outcome);
  const target = runs.length === 1 ? toolRunTarget(runs[0]!) : undefined;
  // A finished command reads better as a count; its command line earns the space only while it is not done.
  if (target && (outcome !== "done" || category !== "run")) return `${verb} ${target.label}`;
  return `${verb} ${runs.length} ${copy.noun[runs.length === 1 ? 0 : 1]}`;
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * What a turn's tool calls did, as one plain line: "Changed hero.css, explored 3 files, ran 2 commands". Only executed
 * calls read as done; a call in progress reads in the present tense ("running pnpm build"), and a failed, blocked or
 * unfinished one as tried ("tried to change important.txt"), so the line never claims an effect that did not happen.
 */
export function summarizeTurnToolRuns(
  runs: readonly ChatToolRunRecord[],
  live: boolean,
  working: boolean = live,
): string {
  const groups = new Map<string, ChatToolRunRecord[]>();
  for (const run of runs) {
    const key = `${outcomeOf(run, live, working)}:${toolCategory(run.toolName)}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const clauses = OUTCOME_ORDER.flatMap((outcome) =>
    CATEGORY_ORDER.flatMap((category) => {
      const group = groups.get(`${outcome}:${category}`);
      return group ? [clause(category, outcome, group)] : [];
    }),
  );
  return clauses.map((text, index) => (index === 0 ? text : lowerFirst(text))).join(", ");
}

function executedSearchResults(run: ChatToolRunRecord): unknown[] {
  if (run.toolName === "browser.search" && run.status === "executed") return [run.result];
  const steps = run.result?.steps;
  if (run.toolName !== "chat.tool_batch" || !Array.isArray(steps)) return [];
  return steps
    .filter((step) => step?.toolName === "browser.search" && step.outcome === "executed")
    .map((step) => step.result);
}

function exhaustedFirecrawlBackups(args: Record<string, unknown> | undefined, reason: unknown): boolean {
  if (args?.backend !== "firecrawl" || args.firecrawlFallbackToNative === false || typeof reason !== "string") {
    return false;
  }
  // Older Gateways emit this prefix only after exhausting the configured built-in engines.
  // The reviewed arguments establish that Firecrawl came first. Keep raw failure text out of Chat.
  const firstEngine = /^(?:execution error: )?browser\.search failed: ([a-z]+):/u.exec(reason)?.[1];
  return isWebSearchNativeEngine(firstEngine);
}

function runExhaustedFirecrawlBackups(run: ChatToolRunRecord): boolean {
  if (run.toolName === "browser.search") {
    return (run.status === "failed" || run.status === "blocked") && exhaustedFirecrawlBackups(run.args, run.error);
  }
  const planned = run.args?.steps;
  const steps = run.result?.steps;
  if (run.toolName !== "chat.tool_batch" || !Array.isArray(steps) || !Array.isArray(planned)) return false;
  return steps.some(
    (step, index) =>
      step?.toolName === "browser.search" &&
      (step.outcome === "failed" || step.outcome === "blocked") &&
      planned[index]?.toolName === "browser.search" &&
      exhaustedFirecrawlBackups(planned[index].args, step.policyReason),
  );
}

export function summarizeFirecrawlSearchFallback(runs: readonly ChatToolRunRecord[]): string | undefined {
  let usedBackup = false;
  const engines = new Set<string>();
  for (const value of runs.flatMap(executedSearchResults)) {
    if (!value || typeof value !== "object") continue;
    const result = value as Record<string, unknown>;
    if (result.requestedBackend !== "firecrawl" || result.backend !== "native" || result.fallbackUsed !== true)
      continue;
    usedBackup = true;
    if (isWebSearchNativeEngine(result.engine)) engines.add(ENGINE_LABELS[result.engine]);
  }
  if (!usedBackup) {
    return runs.some(runExhaustedFirecrawlBackups)
      ? "Firecrawl was unavailable. The backup search engines couldn’t complete the search."
      : undefined;
  }
  if (engines.size === 0) return "Firecrawl was unavailable. Used backup web search.";
  const names = new Intl.ListFormat("en-US").format(engines);
  return `Firecrawl was unavailable. Used ${names} for web search.`;
}

/**
 * Whether running this tool again may change something outside the chat. A recorded outcome that changed or may have
 * changed something says yes; a recorded potential decides next; with none recorded only a tool known to explore says no.
 */
export function mayChangeThingsOnRetry(run: ChatToolRunRecord): boolean {
  if (run.effectOutcomeKind === "concrete" || run.effectOutcomeKind === "uncertain") return true;
  if (run.effectPotential === "none") return false;
  if (run.effectPotential === "unknown") return true;
  return toolCategory(run.toolName) !== "explore";
}
