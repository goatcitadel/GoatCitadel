import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import {
  buildApprovalReviewEvidenceModel,
  hasPurposeSpecificApprovalEvidence,
} from "@goatcitadel/mission-control-shared/content/approval-generic-evidence";
import { codeModeRequestInput } from "@goatcitadel/mission-control-shared/content/code-mode-request-input";
import { readEntries, text } from "../chat/code-mode-request-copy";

/** Everything a request would do, as its Inbox row shows it. */
export type InboxRowAction =
  | { kind: "tool"; block: string[]; facts: string[] }
  | { kind: "code"; goal: string; source: string; language?: string; reads: string[]; input?: string };

const CODE_REQUEST = "code_mode.request";
const ROW_RISKS: readonly unknown[] = ["safe", "caution", "danger"];
/** These always carry content or evidence with a review of its own. */
const REVIEWED_ELSEWHERE: readonly string[] = [
  "memory.write",
  "memory.upsert",
  "code_mode.run",
  "remote_worker.native_runtime",
];

function needsOwnReview(tool: string): boolean {
  if (tool === CODE_REQUEST) return false;
  return REVIEWED_ELSEWHERE.includes(tool) || tool.startsWith("mcp.") || hasPurposeSpecificApprovalEvidence(tool);
}

/** Whether a list item may turn out to be decidable in its row, so its record is worth reading. */
export function canDecideInRow(item: OperatorInboxItem): boolean {
  return (
    item.kind === "approval" &&
    Boolean(item.source.approvalId) &&
    ROW_RISKS.includes(item.riskLevel) &&
    !item.source.installWide &&
    !item.source.planId &&
    !needsOwnReview(item.source.toolName ?? "")
  );
}

const REQUESTS_ON_SIGHT = 5;

/** The waiting items, in the order shown, whose exact request loads on sight; the rest wait for "Show request". */
export function requestsShownOnSight(waiting: readonly OperatorInboxItem[]): ReadonlySet<string> {
  return new Set(
    waiting
      .filter(canDecideInRow)
      .slice(0, REQUESTS_ON_SIGHT)
      .map((item) => item.id),
  );
}

/**
 * The exact action of an approval record, or null when the row could not show all of it or the record is not the one
 * the list describes. Only a non-null action may be approved in the row.
 */
export function inboxRowAction(
  item: OperatorInboxItem,
  approval: ApprovalRequest,
  workspaceId: string,
): InboxRowAction | null {
  const toolName = approval.linkage?.toolName;
  if (
    !canDecideInRow(item) ||
    approval.status !== "pending" ||
    approval.approvalId !== item.source.approvalId ||
    approval.riskLevel !== item.riskLevel ||
    toolName !== item.source.toolName ||
    (approval.linkage?.workspaceId ?? workspaceId) !== workspaceId ||
    approval.mcpElicitation ||
    needsOwnReview(approval.kind)
  )
    return null;
  const previewTool = approval.preview?.toolName;
  if (previewTool !== undefined && previewTool !== (toolName ?? approval.kind)) return null;
  if (item.summary.startsWith("Path: ") && item.summary !== `Path: ${text(approval.preview?.path)}`) return null;
  return approval.kind === CODE_REQUEST ? codeAction(approval) : toolAction(approval);
}

const CODE_ARGUMENTS: readonly string[] = ["goal", "source", "language", "reads", "input"];

function codeAction({ payload }: ApprovalRequest): InboxRowAction | null {
  const goal = text(payload?.goal);
  if (!goal || typeof payload.source !== "string" || !payload.source.trim()) return null;
  if (Object.keys(payload).some((key) => !CODE_ARGUMENTS.includes(key))) return null;
  const reads = readEntries(payload);
  // An entry the row cannot name would be a file it does not mention.
  if (payload.reads !== undefined && (!Array.isArray(payload.reads) || payload.reads.length !== reads.length))
    return null;
  const input = codeModeRequestInput(payload.input);
  const language = text(payload.language);
  return {
    kind: "code",
    goal,
    source: payload.source,
    reads,
    ...(language ? { language } : {}),
    ...(input ? { input } : {}),
  };
}

/** Preview fields that describe the approval, not what the action does; the outside-root read gets its own sentence. */
const DESCRIPTIVE_FIELDS: readonly string[] = ["toolName", "reviewKind", "rememberFacts", "outsideRootRead"];
const LINKED_IDS = ["sessionId", "turnId", "taskId", "workspaceId"] as const;
const OUTSIDE_READ =
  "Outside the workspace: this reads a file outside the workspace and project folders. Approve only if you meant to share it.";

function toolAction(approval: ApprovalRequest): InboxRowAction | null {
  const evidence = buildApprovalReviewEvidenceModel(approval.preview);
  if (!evidence || evidence.changes.length || evidence.technicalDetails?.length) return null;
  if (!evidence.commands.length && !evidence.targets.length) return null;
  const listed = [...evidence.targets, ...evidence.commands, ...evidence.supporting];
  const unlisted = unlistedFacts(approval, new Set(listed.map((line) => line.slice(line.indexOf(": ") + 2))));
  if (!unlisted) return null;
  // One plain command stands alone; any other field keeps the label that says what it is.
  const commands = evidence.commands.map((line) => line.replace(/^Command: /u, ""));
  return {
    kind: "tool",
    block: commands.length ? commands : evidence.targets,
    facts: [
      ...(commands.length ? evidence.targets : []),
      ...(approval.preview.outsideRootRead === true ? [OUTSIDE_READ] : []),
      ...evidence.supporting,
      ...unlisted,
      ...(approval.rollbackNote ? [`Recovery: ${approval.rollbackNote}`] : []),
    ],
  };
}

/**
 * The preview fields and tool arguments the evidence leaves out, such as a working directory, as lines; null when one
 * is too long or structured for a line, or when the preview and the arguments disagree.
 */
function unlistedFacts(approval: ApprovalRequest, listed: ReadonlySet<string>): string[] | null {
  const { preview, linkage } = approval;
  const payload = approval.payload ?? {};
  const lines = new Set<string>();
  for (const [key, value] of [...Object.entries(preview), ...Object.entries(payload)]) {
    if (isEmpty(value) || LINKED_IDS.some((id) => id === key && linkage?.[id] === value)) continue;
    if (preview[key] === value && DESCRIPTIVE_FIELDS.includes(key)) continue;
    if (
      !isEmpty(preview[key]) &&
      !isEmpty(payload[key]) &&
      JSON.stringify(preview[key]) !== JSON.stringify(payload[key])
    )
      return null;
    // The evidence lines come from the preview, so an argument the preview lacks is never already listed.
    if (!isEmpty(preview[key]) && isListed(value, listed)) continue;
    if (!isShortValue(value)) return null;
    lines.add(`${fieldLabel(key)}: ${String(value)}`);
  }
  return [...lines];
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

function isListed(value: unknown, listed: ReadonlySet<string>): boolean {
  if (typeof value === "string") return listed.has(value);
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string") &&
    (listed.has(value.join(", ")) || listed.has(value.join(" | ")))
  );
}

const FACT_MAX_CHARS = 300;

function isShortValue(value: unknown): boolean {
  if (typeof value === "string") return value.length <= FACT_MAX_CHARS && !/[\r\n]/u.test(value);
  return typeof value === "number" || typeof value === "boolean";
}

const FIELD_LABELS: ReadonlyMap<string, string> = new Map([
  ["cwd", "Working directory"],
  ["timeoutMs", "Timeout (ms)"],
]);

function fieldLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim();
  return FIELD_LABELS.get(key) ?? words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}
