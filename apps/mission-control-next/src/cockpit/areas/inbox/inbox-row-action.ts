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
  | {
      kind: "code";
      goal: string;
      source: string;
      language?: string;
      reads: string[];
      input?: string;
      facts: string[];
    };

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
const CODE_PREVIEW_FIELDS: readonly string[] = ["toolName", "rememberFacts", "outsideRootRead"];

function codeAction(approval: ApprovalRequest): InboxRowAction | null {
  const { payload, preview } = approval;
  const goal = text(payload?.goal);
  if (!goal || typeof payload.source !== "string" || !payload.source.trim()) return null;
  if (Object.keys(payload).some((key) => !CODE_ARGUMENTS.includes(key))) return null;
  const unknown = Object.entries(preview ?? {}).some(
    ([key, value]) => !isEmpty(value) && !CODE_PREVIEW_FIELDS.includes(key) && !isLinkedId(approval, key, value),
  );
  if (unknown) return null;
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
    facts: [...outsideReadFact(approval), ...recoveryFact(approval)],
  };
}

const OUTSIDE_READ =
  "Outside the workspace: this reads a file outside the workspace and project folders. Approve only if you meant to share it.";
const outsideReadFact = ({ preview }: ApprovalRequest) => (preview?.outsideRootRead === true ? [OUTSIDE_READ] : []);
const recoveryFact = ({ rollbackNote }: ApprovalRequest) => (rollbackNote ? [`Recovery: ${rollbackNote}`] : []);

function toolAction(approval: ApprovalRequest): InboxRowAction | null {
  const evidence = buildApprovalReviewEvidenceModel(approval.preview);
  if (!evidence || evidence.changes.length || evidence.technicalDetails?.length) return null;
  if (!evidence.commands.length && !evidence.targets.length) return null;
  const plain = plainFacts(approval);
  if (!plain) return null;
  // One plain command stands alone; any other field keeps the label that says what it is.
  const commands = evidence.commands.map((line) => line.replace(/^Command: /u, ""));
  return {
    kind: "tool",
    block: commands.length ? commands : evidence.targets,
    facts: [
      ...(commands.length ? evidence.targets : []),
      ...outsideReadFact(approval),
      ...evidence.supporting,
      ...plain,
      ...recoveryFact(approval),
    ],
  };
}

/** Preview fields that describe the approval, not what the action does; the outside-root read gets its own sentence. */
const DESCRIPTIVE_FIELDS: readonly string[] = ["toolName", "reviewKind", "rememberFacts", "outsideRootRead"];
const LINKED_IDS = ["sessionId", "turnId", "taskId", "workspaceId"] as const;

/**
 * The only fields the row prints although the evidence does not: settings and places that are never secret. The
 * Gateway's preview leaves other arguments out on purpose (it hides cookie, storage and credential values), so any
 * name not listed here sends the request to its review, unprinted.
 */
const PLAIN_FIELDS: ReadonlyMap<string, { label: string; type: "string" | "number" | "boolean" }> = new Map([
  ["cwd", { label: "Working directory", type: "string" }],
  ["timeoutMs", { label: "Timeout (ms)", type: "number" }],
  ["from", { label: "From", type: "string" }],
  ["to", { label: "To", type: "string" }],
  ["recursive", { label: "Recursive", type: "boolean" }],
  ["limit", { label: "Limit", type: "number" }],
  ["maxResults", { label: "Maximum results", type: "number" }],
  ["maxChars", { label: "Maximum characters", type: "number" }],
  ["offset", { label: "Offset", type: "number" }],
  ["backend", { label: "Backend", type: "string" }],
]);

/** Arguments the Gateway's preview shows under another field, by tool ("*" is every tool). */
const SHOWN_AS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "*": { url: "target", host: "target" },
  "browser.search": { query: "input" },
  "browser.errand": { goal: "input" },
  "desktop.errand": { goal: "input" },
  "git.branch.create": { branch: "branchTarget" },
  "git.branch.switch": { branch: "branchTarget" },
  "git.worktree.create": { branch: "branchTarget" },
};

/**
 * The plain fields the evidence leaves out, such as a working directory, as lines; null when the request has a field
 * the row neither shows nor may print, or when the preview and the arguments disagree.
 */
function plainFacts(approval: ApprovalRequest): string[] | null {
  const { preview } = approval;
  const payload = approval.payload ?? {};
  const lines = new Set<string>();
  for (const [key, value] of Object.entries(preview)) {
    if (isEmpty(value) || DESCRIPTIVE_FIELDS.includes(key) || isLinkedId(approval, key, value)) continue;
    if (isEvidence(key, value)) continue;
    const line = plainLine(key, value);
    if (!line) return null;
    lines.add(line);
  }
  for (const [key, value] of Object.entries(payload)) {
    if (isEmpty(value) || isLinkedId(approval, key, value)) continue;
    if (!isEmpty(preview[key])) {
      // The preview's own field is shown above, so the argument only has to be the same.
      if (JSON.stringify(preview[key]) !== JSON.stringify(value)) return null;
      continue;
    }
    if (isShownAs(approval, key, value)) continue;
    const line = plainLine(key, value);
    if (!line) return null;
    lines.add(line);
  }
  return [...lines];
}

/** Whether the evidence has a line for exactly this field: its own label with this value. */
function isEvidence(key: string, value: unknown): boolean {
  if (typeof value === "object" && !(Array.isArray(value) && value.every((entry) => typeof entry === "string")))
    return false;
  const own = buildApprovalReviewEvidenceModel({ [key]: value });
  return Boolean(own && own.targets.length + own.commands.length + own.supporting.length);
}

function isShownAs({ kind, preview }: ApprovalRequest, key: string, value: unknown): boolean {
  const field = SHOWN_AS[kind]?.[key] ?? SHOWN_AS["*"]?.[key];
  // The preview trims what it shows; the action is the same without the outer spaces.
  return Boolean(field && text(value) && text(value) === text(preview[field]) && isEvidence(field, preview[field]));
}

function isLinkedId({ linkage }: ApprovalRequest, key: string, value: unknown): boolean {
  return LINKED_IDS.some((id) => id === key && linkage?.[id] === value);
}

function plainLine(key: string, value: unknown): string | undefined {
  const field = PLAIN_FIELDS.get(key);
  return field && typeof value === field.type ? `${field.label}: ${String(value)}` : undefined;
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}
