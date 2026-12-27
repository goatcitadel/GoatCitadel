/** What each recorded tool result of a reply says about its work, read by the server and never by the model. */
import { stripVTControlCharacters } from "node:util";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { listReadOnlyBuiltinToolNames } from "@goatcitadel/policy-engine";
import {
  isDocumentFile,
  readCommand,
  type CommandReading,
  type TakenFile,
  type WorkChange,
  type WorkCheckKind,
} from "./chat-finished-work-commands.js";
import { codingTestReceipt } from "./chat-sustained-coding-state.js";

export type WorkOutcome = "worked" | "partly" | "failed" | "blocked" | "refused" | "uncertain" | "unfinished";

export interface WorkCheck {
  readonly kinds: readonly WorkCheckKind[];
  /** Undefined when nothing recorded says how it ended. */
  readonly passed: boolean | undefined;
  readonly scope: readonly string[];
}

export interface WorkResult {
  /** The short name this result has in the call to the model. */
  readonly name: string;
  readonly run: ChatToolRunRecord;
  readonly outcome: WorkOutcome;
  readonly check?: WorkCheck;
  /** The checks it was meant to run, also when it was stopped before it could. */
  readonly wantedChecks: readonly WorkCheckKind[];
  readonly changes: WorkChange;
  /** One command changed files after its own check. */
  readonly changesAfterCheck: boolean;
  /** Files that it was to delete, move or rename, also when that didn't work. */
  readonly takesAway: readonly TakenFile[];
  /** Text of a page, file or document came back. A list of search hits is not an opened source. */
  readonly openedSource: boolean;
  /** It can only have read or checked something, so it never shows that something was changed. */
  readonly onlyLooks: boolean;
  /** A shell command whose purpose isn't known here, so it may be any check. */
  readonly unknownCommand: boolean;
}

const CHECK_TOOLS: Readonly<Record<string, WorkCheckKind>> = {
  "tests.run": "tests",
  "lint.run": "lint",
  "build.run": "build",
};
const FILE_TOOLS: ReadonlySet<string> = new Set([
  "fs.write",
  "fs.patch",
  "fs.copy",
  "fs.move",
  "fs.delete",
  "project.files.save",
  "project.files.delete",
]);
const DELETES_FILES: ReadonlySet<string> = new Set(["fs.delete", "project.files.delete"]);
const CREATES_DOCUMENTS = /^(?:(?:documents|presentations|artifacts|image|video)\.|obsidian\.append$)/u;
/** Work done elsewhere, whose own steps are not recorded in this reply. A connector's tools are `mcp.<server>.<tool>`. */
const WORKS_ELSEWHERE = /^(?:agent\.fanout|code_mode\.request|mcp\..+)$/u;
const LOOKUP_NAME =
  /\.(?:read|read_\w+|get|get_\w+|list|list_\w+|search|search_\w+|find|stat|status|diff|history|query|grep|navigate|extract|extract_text|screenshot|free_busy|background_output|research)$/u;
/** Tools whose failed call may still have changed something outside the workspace. */
const ACTS_OUTSIDE =
  /^(?:gmail|calendar|channel|webhook|smtp|discord|slack|telegram|whatsapp|line|mattermost|nextcloud-talk|google-chat|teams|zalo|schedule|notify|mcp|mesh|plugin|extension|a2a|integration|connector)[.:]|^(?:http\.post|browser\.interact|browser\.errand|desktop\.errand|obsidian\.append)$/u;
const OPENS_SOURCES: ReadonlySet<string> = new Set([
  "browser.navigate",
  "browser.extract",
  "http.get",
  "fs.read",
  "file.read_range",
  "context.read_range",
  "project.files.read",
  "tool_artifact.read",
  "gmail.read",
  "gmail.get_message",
  "gmail.get_thread",
  "obsidian.read",
]);
/** These bring back passages or findings instead of one page, under a list. */
const BRINGS_FINDINGS: Readonly<Record<string, readonly string[]>> = {
  "docs.search": ["items", "chunks"],
  "local_business.research": ["localBusinessResearch", "results"],
  "browser.errand": ["answer", "summary", "result"],
};
const CONNECTOR_FINDINGS = ["content", "contentItems", "structuredContent", "output", "result"] as const;
/** How a group of helpers ended, where that isn't simply done. */
const HELPERS_ENDED: Readonly<Record<string, WorkOutcome>> = {
  partial: "partly",
  failed: "failed",
  cancelled: "failed",
  blocked: "blocked",
};
const SOURCE_TEXT_FIELDS = [
  "text",
  "textSnippet",
  "content",
  "body",
  "bodySnippet",
  "snippet",
  "markdown",
  "extractedText",
  "lines",
] as const;
/** How the project's own test, lint and build scripts report that they ended with an error. */
const FAILED_WITH = /^(?:execution error: )?Command failed with exit code (-?\d+)/u;
/** The write tool refuses to write what the file already holds. The file is then as it was asked for. */
const ALREADY_WRITTEN = /\bfs\.write made no changes to\b/u;
const REFUSED_PAGE = /captcha|access denied|verify you are human/iu;
const PRINTED_FAILURE =
  /\b[1-9]\d* (?:tests? )?(?:failed|failing|failures?|errors?)\b|^[^\S\n]*FAIL(?:ED)?\b|\berror TS\d+|ELIFECYCLE|# fail [1-9]|test result: FAILED/mu;
const PRINTED_TEST_SUCCESS = /\b[1-9]\d* (?:tests? )?(?:passed|passing)\b|# pass [1-9]|test result: ok|^ok\s+\S+/mu;

export function readWorkResults(toolRuns: readonly ChatToolRunRecord[]): WorkResult[] {
  const readOnlyTools = listReadOnlyBuiltinToolNames();
  return toolRuns.map((run, index) => {
    const command = ranCommand(run);
    const outcome = readOutcome(run, command);
    const check = readCheck(run, command);
    return {
      name: `r${index + 1}`,
      run,
      outcome,
      ...(check ? { check } : {}),
      wantedChecks: check?.kinds ?? wantedChecks(run, command),
      changes: readChanges(run, outcome, command),
      changesAfterCheck: command?.changesAfterCheck ?? false,
      takesAway: command?.takesAway ?? readTakenFiles(run),
      openedSource:
        (outcome === "worked" || outcome === "partly") && (command?.printsFile ? printedText(run) : opensSource(run)),
      onlyLooks: command
        ? command.onlyLooks
        : readOnlyTools.has(run.toolName) || LOOKUP_NAME.test(run.toolName) || run.toolName in CHECK_TOOLS,
      unknownCommand: command?.changes === "maybe" && command.checks.length === 0,
    };
  });
}

function wantedChecks(run: ChatToolRunRecord, command: CommandReading | undefined): readonly WorkCheckKind[] {
  const kind = CHECK_TOOLS[run.toolName];
  return kind ? [kind] : (command?.checks ?? []);
}

function ranCommand(run: ChatToolRunRecord): CommandReading | undefined {
  const reads = run.toolName === "shell.background_output" ? run.result?.command : run.args?.command;
  return /^shell\./u.test(run.toolName) && typeof reads === "string" ? readCommand(reads) : undefined;
}

function readOutcome(run: ChatToolRunRecord, command: CommandReading | undefined): WorkOutcome {
  const result = run.result ?? {};
  if (run.status === "started" || run.status === "approval_required") return "unfinished";
  if (run.status === "blocked") {
    if (["denied", "withdrawn", "expired"].includes(String(result.approvalOutcome))) return "refused";
    return couldNotReadFolder(result) ? "failed" : "blocked";
  }
  if (isUncertain(run, result)) return "uncertain";
  if (run.status === "failed") return ALREADY_WRITTEN.test(run.error ?? "") ? "worked" : "failed";
  if (/^(?:started|running|pending|waiting|queued)$/u.test(String(result.status))) return "unfinished";
  const helpersEnded = run.toolName === "agent.fanout" ? HELPERS_ENDED[String(result.status)] : undefined;
  if (helpersEnded) return helpersEnded;
  const httpStatus = Number(result.statusCode ?? result.httpStatus ?? result.status ?? 200);
  const exitCode = run.toolName.startsWith("shell.") && !answersWithOne(run, command) ? (result.exitCode ?? 0) : 0;
  return httpStatus >= 400 || exitCode !== 0 || result.blocked === true || Boolean(result.error) ? "failed" : "worked";
}

/** A search that finds nothing ends with 1. An error message means that something else went wrong. */
function answersWithOne(run: ChatToolRunRecord, command: CommandReading | undefined): boolean {
  if (run.result?.exitCode !== 1 || !command?.oneIsAnAnswer || hasContent(run.result.stderr)) return false;
  return command.oneIsAnAnswer === "always" || printedText(run);
}

/** A folder outside the workspace stays closed. One that couldn't be read or checked can work on another try. */
function couldNotReadFolder({ workspacePathBridge }: Record<string, unknown>): boolean {
  const reason = (workspacePathBridge as { reasonCode?: unknown } | undefined)?.reasonCode;
  return typeof reason === "string" && reason !== "outside_jail" && reason !== "symlink_escape";
}

function isUncertain(run: ChatToolRunRecord, result: Record<string, unknown>): boolean {
  if (result.externalOutcome === "unknown_after_send" || result.manualReconciliationRequired === true) return true;
  if (run.effectEvidence?.reason === "interrupted_after_possible_dispatch") return true;
  return (
    run.status === "failed" &&
    run.effectOutcomeKind === "uncertain" &&
    ACTS_OUTSIDE.test(run.toolName) &&
    !LOOKUP_NAME.test(run.toolName)
  );
}

function readCheck(run: ChatToolRunRecord, command: CommandReading | undefined): WorkCheck | undefined {
  // A reused result is a copy: the check did not run again.
  if (run.reused) return undefined;
  const folder = typeof run.args?.cwd === "string" && run.args.cwd ? [`in ${run.args.cwd}`] : [];
  const kind = CHECK_TOOLS[run.toolName];
  if (kind) {
    const failedWith = FAILED_WITH.exec(run.error ?? "")?.[1];
    if (run.status !== "executed" && !failedWith) return undefined;
    const filter = typeof run.args?.filter === "string" && run.args.filter ? [run.args.filter] : [];
    return { kinds: [kind], passed: hasPassed(Number(failedWith ?? 0)), scope: [...filter, ...folder] };
  }
  if (!command || run.status !== "executed" || run.toolName === "shell.exec_background") return undefined;
  if (run.toolName === "shell.background_output" && run.result?.running !== false) return undefined;
  const kinds = command.checks.length > 0 ? command.checks : codingTestReceipt(run) ? (["tests"] as const) : [];
  if (kinds.length === 0) return undefined;
  const counts = command.exitCodeCounts || command.checks.length === 0;
  return { kinds, passed: readPassed(run, kinds, counts), scope: [...command.scope, ...folder] };
}

/** A command that was cut off has -1, which says nothing about the check. */
function hasPassed(exitCode: number): boolean | undefined {
  return exitCode < 0 ? undefined : exitCode === 0;
}

function readPassed(run: ChatToolRunRecord, kinds: readonly WorkCheckKind[], counts: boolean): boolean | undefined {
  const exitCode = run.result?.exitCode;
  if (typeof exitCode !== "number" || exitCode < 0) return undefined;
  if (counts) return hasPassed(exitCode);
  const printed = stripVTControlCharacters([run.result?.stdout, run.result?.stderr].filter(isText).join("\n"));
  if (PRINTED_FAILURE.test(printed)) return false;
  return kinds.every((kind) => kind === "tests") && PRINTED_TEST_SUCCESS.test(printed) ? true : undefined;
}

function readChanges(run: ChatToolRunRecord, outcome: WorkOutcome, command: CommandReading | undefined): WorkChange {
  const ran = run.status === "executed" || outcome === "uncertain" || outcome === "unfinished";
  if (!ran || run.status === "approval_required") return "none";
  if (command) return run.toolName === "shell.background_output" ? "none" : command.changes;
  if (FILE_TOOLS.has(run.toolName)) return onlyTouchesDocuments(run) ? "documents" : "files";
  if (run.toolName === "git.branch.switch") return "files";
  if (CREATES_DOCUMENTS.test(run.toolName)) return "documents";
  return WORKS_ELSEWHERE.test(run.toolName) && !LOOKUP_NAME.test(run.toolName) ? "maybe" : "none";
}

function readTakenFiles({ toolName, args = {} }: ChatToolRunRecord): readonly TakenFile[] {
  if (DELETES_FILES.has(toolName)) return isText(args.path) ? [{ from: args.path }] : [];
  return toolName === "fs.move" && isText(args.from) && isText(args.to) ? [{ from: args.from, to: args.to }] : [];
}

function onlyTouchesDocuments(run: ChatToolRunRecord): boolean {
  const files = [run.args?.path, run.args?.from, run.args?.to].filter(isText);
  return files.length > 0 && files.every(isDocumentFile);
}

function opensSource(run: ChatToolRunRecord): boolean {
  const result = run.result ?? {};
  if (run.toolName === "agent.fanout") return hasHelperFindings(result.results);
  const findings = run.toolName.startsWith("mcp.") ? CONNECTOR_FINDINGS : BRINGS_FINDINGS[run.toolName];
  if (findings) return findings.some((field) => hasContent(result[field]));
  if (!OPENS_SOURCES.has(run.toolName)) return false;
  const text = SOURCE_TEXT_FIELDS.map((field) => result[field])
    .filter((value) => typeof value === "string" || Array.isArray(value))
    .join("\n");
  return Boolean(text.trim()) && !REFUSED_PAGE.test(text.slice(0, 1000));
}

/** Helpers that did not finish found nothing. */
function hasHelperFindings(results: unknown): boolean {
  const helpers = Array.isArray(results) ? (results as Record<string, unknown>[]) : [];
  return helpers.some(
    ({ status, output, summary }) => status === "completed" && (hasContent(output) || hasContent(summary)),
  );
}

/** A long output is kept as a file, and the record holds only its beginning. */
function printedText({ result }: ChatToolRunRecord): boolean {
  return hasContent(result?.stdout) || hasContent(result?.snippet);
}

function hasContent(value: unknown): boolean {
  if (typeof value === "string") return Boolean(value.trim());
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}
