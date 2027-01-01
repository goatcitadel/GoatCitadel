import {
  toolGroupForTool,
  type ChatThreadTurnRecord,
  type ChatToolRunRecord,
  type DesignAdvisory,
} from "@goatcitadel/contracts";
import { chatToolDisplayName } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-display-name";
import {
  getChatToolRunDiagnostics,
  isFailedCodeModeRequest,
} from "@goatcitadel/mission-control-shared/components/chat/chat-tool-diagnostics";
import { projectChatToolEffectTruth } from "@goatcitadel/mission-control-shared/components/chat/chat-tool-effect-truth";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import { ChatToolOutput } from "./ChatToolOutput";
import { ChatToolRunSummary } from "./ChatToolRunSummary";
import { ChatToolApprovalLine } from "./ChatToolApprovalLine";
import { asked, nameThings } from "./chat-finished-work";
import { groupToolRunRetries } from "./chat-tool-run-groups";
import { isAwaitingApprovedReceipt, toolRunTarget, type ToolRunTarget } from "./chat-tool-run-summary";
import { toolRunDuration, toolRunLineChanges } from "./chat-tool-run-change-stats";
import { presentToolRunStatus } from "./chat-vocabulary";
import { failureLine, failureReason } from "./code-mode-request-copy";
import { toolHref } from "../capabilities/tools/tool-panel-links";
import { presentErrorText } from "../../lib/present-error";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { RecordedErrorDetails } from "../../ui/RecordedErrorDetails";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
function activityLabel(tool: ChatToolRunRecord): string {
  return presentToolRunStatus(tool).label;
}
const WEB_PAGE_READ_TOOL_NAMES = new Set(["browser.navigate", "browser.extract", "http.get"]);
const isQuietWebLookupEffect = (tool: ChatToolRunRecord, tone: "none" | "uncertain" | "concrete"): boolean =>
  tone === "uncertain" && (tool.toolName === "browser.search" || WEB_PAGE_READ_TOOL_NAMES.has(tool.toolName));
/** Informational design advisories the gateway attached to a governed UI file write; shape-checked, never trusted blindly. */
function readDesignAdvisories(tool: ChatToolRunRecord): DesignAdvisory[] {
  const raw = tool.result?.designAdvisories;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { ruleId, line, summary, scope } = entry as Record<string, unknown>;
    return typeof ruleId === "string" && typeof summary === "string" && typeof line === "number"
      ? [{ ruleId, line, summary, ...(scope === "patch" ? { scope: "patch" as const } : {}) }]
      : [];
  });
}

/** A Code Mode request whose code failed settles as a call, so its recorded error is in its result. */
const failedRequestError = (tool: ChatToolRunRecord): string =>
  isFailedCodeModeRequest(tool) ? failureReason(tool) : "";

/** What is recorded for a stored output that has no summary of its own. The row's link to the output says it better. */
const STORED_OUTPUT_NOTE = /^Stored \S+ output as an artifact to keep live context compact\.$/u;

/** How the policy engine marks what a tool itself said went wrong. */
const TOOL_ERROR_LABEL = "execution error: ";

/**
 * The note tools' own sentences are written for the person who reads them, so a folder such as D:\Notes or a note called
 * “Offline kit” in one must not make it look like technical text.
 */
function toolErrorText({ toolName, status, error }: ChatToolRunRecord): string {
  if (!error) return "";
  const isOwnWording = toolName.startsWith("obsidian.") && (status === "failed" || error.startsWith(TOOL_ERROR_LABEL));
  if (!isOwnWording) return presentErrorText(error).summary;
  return error.startsWith(TOOL_ERROR_LABEL) ? error.slice(TOOL_ERROR_LABEL.length) : error;
}

function toolRunSummaryText(tool: ChatToolRunRecord): string {
  const requestError = failedRequestError(tool);
  return (
    // An approved call that settled records empty guidance, which is no guidance.
    tool.failureGuidance ||
    // A failed Code Mode request reads as its card says it; the recorded error stays under technical details.
    (requestError ? failureLine(requestError) : "") ||
    getChatToolRunDiagnostics(tool).summary?.replace(STORED_OUTPUT_NOTE, "") ||
    toolErrorText(tool)
  );
}

/** The outcomes of an approval you or the clock ended: the call was stopped by that decision, not by a rule. */
const APPROVAL_ENDED_OUTCOMES = new Set(["denied", "withdrawn", "expired"]);

/**
 * A blocked call that can link to the page showing why: not stopped by your own decision on its approval, and a tool in
 * a group, since the group's panel is what names the rule. The record names no rule itself, so a tool in no group (a
 * connector's) gets no link.
 */
function blockedByRule(tool: ChatToolRunRecord): boolean {
  const outcome = tool.result?.approvalOutcome;
  return (
    tool.status === "blocked" &&
    !(typeof outcome === "string" && APPROVAL_ENDED_OUTCOMES.has(outcome)) &&
    toolGroupForTool(tool.toolName) !== undefined
  );
}

/** The failed tries before a tool's latest one: folded under its row, never dropped. */
/** What a call touched, after its name. The leading space keeps name and target apart for screen readers too. */
function ToolTarget({ target }: { target: ToolRunTarget }) {
  return (
    <>
      {" "}
      <span
        title={target.full}
        className={`ml-1 text-fg-muted wrap-anywhere ${target.kind === "command" ? "font-mono" : ""}`}
      >
        {target.label}
      </span>
    </>
  );
}

function EarlierTries({ tries }: { tries: ChatToolRunRecord[] }) {
  return (
    <details className="w-full">
      <summary className="cursor-pointer text-fg-muted max-sm:min-h-11 max-sm:content-center">
        {plural(tries.length, "earlier try", "earlier tries")}
      </summary>
      <ol className="mt-1 space-y-2">
        {tries.map((tool, index) => {
          const summary = toolRunSummaryText(tool);
          const target = toolRunTarget(tool);
          // A failed try can still have had an outside effect; its effect note and approval stay visible here.
          const effect = projectChatToolEffectTruth(tool);
          return (
            <li key={tool.toolRunId} data-tool-run-id={tool.toolRunId}>
              <p className="text-fg-secondary">
                Try {index + 1} · {activityLabel(tool)}
                {target ? <ToolTarget target={target} /> : null}
              </p>
              {tool.approvalId ? <ChatToolApprovalLine tool={tool} /> : null}
              {summary ? <ChatToolRunSummary text={summary} /> : null}
              <ChatToolOutput tool={tool} />
              {tool.error ? <RecordedErrorDetails error={tool.error} /> : null}
              {effect ? <p>{effect.plainSummary}</p> : null}
            </li>
          );
        })}
      </ol>
    </details>
  );
}

/** What a finished reply went back to work for, while it does. */
function StillToDo({ turn }: { turn: ChatThreadTurnRecord }) {
  const record = turn.trace?.routing?.finishedWork;
  const isFinishing = record?.phase === "continuing" && record.comparison === "made";
  const things = isFinishing ? record.things.filter((thing) => thing.open && asked(thing)) : [];
  if (!things.length) return null;
  return <p className="mt-1 text-sm text-fg-secondary wrap-anywhere">Still to do: {nameThings(things)}</p>;
}

type ChatToolActivityProps = {
  turn: ChatThreadTurnRecord;
  showTechnicalDetails: boolean;
  /** The turn is still running, so an approved call's receipt may not be recorded yet. */
  live: boolean;
};

export function ChatToolActivityBody(props: ChatToolActivityProps) {
  return (
    <>
      {props.live ? <StillToDo turn={props.turn} /> : null}
      <ToolActivityList {...props} />
    </>
  );
}

function ToolActivityList({ turn, showTechnicalDetails, live }: ChatToolActivityProps) {
  return (
    <ul className="mt-1 divide-y divide-line-subtle">
      {groupToolRunRetries(turn.toolRuns).map(({ key, run: tool, earlier }) => {
        const diagnostics = getChatToolRunDiagnostics(tool);
        const effect = projectChatToolEffectTruth(tool);
        const advisories = readDesignAdvisories(tool);
        const target = toolRunTarget(tool);
        const changes = toolRunLineChanges(tool);
        const duration = toolRunDuration(tool);
        const requestError = failedRequestError(tool);
        const summary = toolRunSummaryText(tool);
        // A failure already on record is never hidden behind "finishing": the row keeps its failure status and summary.
        const finishing =
          isAwaitingApprovedReceipt(tool, live) && !diagnostics.hasFailureSignal && !tool.failureGuidance;
        return (
          <li key={key} data-tool-run-id={tool.toolRunId} className="flex flex-wrap justify-between gap-2 py-2">
            <span className="min-w-0 text-fg-secondary">
              {chatToolDisplayName(tool)}
              {target ? <ToolTarget target={target} /> : null}
              {earlier.length ? <span className="ml-1 text-fg-muted"> {earlier.length + 1} tries</span> : null}
            </span>
            <span className="inline-flex items-center gap-2">
              {changes ? (
                <span className="font-mono">
                  <span aria-hidden="true">
                    <span className="text-status-done">+{changes.added}</span>{" "}
                    <span className="text-status-failed">−{changes.removed}</span>
                  </span>
                  <span className="sr-only">
                    {plural(changes.added, "line")} added, {plural(changes.removed, "line")} removed
                  </span>
                </span>
              ) : null}
              {duration ? <span>{duration}</span> : null}
              <span>
                {finishing ? presentToolRunStatus({ ...tool, status: "started" }).label : activityLabel(tool)}
              </span>
            </span>
            {tool.approvalId ? <ChatToolApprovalLine tool={tool} /> : null}
            {finishing ? <p className="w-full">Finishing after your approval.</p> : null}
            {!finishing && summary ? <ChatToolRunSummary text={summary} /> : null}
            {finishing ? null : <ChatToolOutput tool={tool} />}
            {blockedByRule(tool) ? (
              <div className="w-full">
                <NativeOwnerLink href={toolHref(tool.toolName)} scope={tool.sessionId} className="text-sm">
                  See why it's blocked
                </NativeOwnerLink>
              </div>
            ) : null}
            {earlier.length ? <EarlierTries tries={earlier} /> : null}
            {/* The row shows the summary; the recorded failure stays reachable for technical review. */}
            {tool.error ? (
              <div className="w-full">
                <RecordedErrorDetails error={tool.error} />
              </div>
            ) : null}
            {requestError && requestError !== tool.error && requestError !== failureLine(requestError) ? (
              <div className="w-full">
                <TechnicalDetails label="Recorded error">
                  <p className="break-all font-mono text-xs">{requestError}</p>
                </TechnicalDetails>
              </div>
            ) : null}
            {!finishing && effect && !isQuietWebLookupEffect(tool, effect.tone) ? (
              <p className="w-full">{effect.plainSummary}</p>
            ) : null}
            {/* The row names the tool; its registry name stays reachable for technical review. */}
            {showTechnicalDetails ? (
              <div className="w-full">
                <TechnicalDetails>
                  <p className="break-all font-mono text-xs">Tool {tool.toolName}</p>
                  {effect && isQuietWebLookupEffect(tool, effect.tone) ? (
                    <p className="text-xs">{effect.plainSummary}</p>
                  ) : null}
                </TechnicalDetails>
              </div>
            ) : null}
            {advisories.length ? (
              <div className="w-full">
                <p className="text-fg-secondary">Design advisories ({advisories.length}) · informational</p>
                <ul aria-label="Design advisories" className="mt-1 grid gap-1">
                  {advisories.map((advisory) => (
                    <li key={advisory.ruleId}>
                      {advisory.summary}{" "}
                      <span className="text-fg-muted">
                        {advisory.scope === "patch"
                          ? `(line ${advisory.line} of the patch text)`
                          : `(line ${advisory.line})`}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
