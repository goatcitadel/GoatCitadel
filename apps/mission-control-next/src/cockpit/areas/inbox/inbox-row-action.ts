import { SECRET_REDACTION_MARKER, type ApprovalRequest, type OperatorInboxItem } from "@goatcitadel/contracts";
import { buildApprovalReviewEvidenceModel } from "@goatcitadel/mission-control-shared/content/approval-generic-evidence";
import { codeModeRequestInput } from "@goatcitadel/mission-control-shared/content/code-mode-request-input";
import { readEntries, text } from "../chat/code-mode-request-copy";
import { isCheckedRowTool } from "./inbox-row-tools";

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
const isRowTool = (tool: string) => tool === CODE_REQUEST || isCheckedRowTool(tool);

/** Whether a list item may turn out to be decidable in its row, so its record is worth reading. */
export function canDecideInRow(item: OperatorInboxItem): boolean {
  return (
    item.kind === "approval" &&
    Boolean(item.source.approvalId) &&
    ROW_RISKS.includes(item.riskLevel) &&
    !item.source.installWide &&
    !item.source.planId &&
    isRowTool(item.source.toolName ?? "")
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
 * Every form a hidden value takes in a public record: the redactor's marker with or without a suffix
 * ("[REDACTED_ENV:NAME]"), the lower-case ones some previews write, either inside an encoded address, and its marker
 * for a circular value.
 */
const MASKED = new RegExp(`(?:\\[|%5B)${SECRET_REDACTION_MARKER.slice(1, -1)}|\\[Circular\\]`, "iu");

/** A mask can stand for more than a secret (the rest of a command line), so nothing that has one is decided here. */
function hasMaskedText({ payload, preview, rollbackNote }: ApprovalRequest): boolean {
  return MASKED.test(JSON.stringify([payload, preview, rollbackNote]));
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
    approval.kind !== toolName ||
    hasMaskedText(approval)
  )
    return null;
  const previewTool = approval.preview?.toolName;
  if (previewTool !== undefined && previewTool !== toolName) return null;
  if (item.summary.startsWith("Path: ") && item.summary !== `Path: ${text(approval.preview?.path)}`) return null;
  return approval.kind === CODE_REQUEST ? codeAction(approval) : toolAction(approval);
}

const CODE_ARGUMENTS: readonly string[] = ["goal", "source", "language", "reads", "input"];
const CODE_PREVIEW_FIELDS: readonly string[] = ["toolName", "rememberFacts", "outsideRootRead"];

/** The row's heading for a code request. */
export const codeHeading = (goal: string) => `Run code to ${goal}`;

function codeAction(approval: ApprovalRequest): InboxRowAction | null {
  const { payload, preview } = approval;
  const goal = text(payload?.goal);
  if (!goal || typeof payload.source !== "string" || !payload.source.trim()) return null;
  if (Object.keys(payload).some((key) => !CODE_ARGUMENTS.includes(key))) return null;
  const unknown = Object.entries(preview ?? {}).some(
    ([key, value]) =>
      !isEmpty(value) &&
      !CODE_PREVIEW_FIELDS.includes(key) &&
      !isLinkedId(approval, key, value) &&
      // A title that only repeats the row's heading adds nothing; any other says something the row does not.
      !(key === "title" && value === codeHeading(goal)),
  );
  if (unknown) return null;
  const reads = readEntries(payload);
  // An entry the row cannot name would be a file it does not mention.
  if (payload.reads !== undefined && (!Array.isArray(payload.reads) || payload.reads.length !== reads.length))
    return null;
  // An empty input is still named; only an absent one is left out.
  const input = codeModeRequestInput(payload.input) ?? JSON.stringify(payload.input);
  const language = text(payload.language);
  if (payload.language !== undefined && !language) return null;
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
  const targets = evidence.targets.map(plainLabel);
  const supporting = evidence.supporting.map(plainLabel);
  // One plain command stands alone; any other field keeps the label that says what it is.
  const commands = evidence.commands.map((line) => plainLabel(line).replace(/^Command: /u, ""));
  const block = commands.length ? commands : targets;
  if (!block.length) return null;
  const plain = plainFacts(approval);
  if (!plain) return null;
  const facts = [...targets, ...outsideReadFact(approval), ...supporting, ...plain, ...recoveryFact(approval)];
  return { kind: "tool", block, facts: [...new Set(facts)].filter((fact) => !block.includes(fact)) };
}

/**
 * An evidence line with its generated label in plain words. A "… Summary" field is written as a line of its own
 * ("Maximum results: 5", or a sentence), so its label goes; a bare value ("Quick") keeps the part that says what it is.
 */
function plainLabel(line: string): string {
  const end = line.indexOf(": ");
  const label = line.slice(0, Math.max(end, 0));
  if (!/^[\p{L}\p{N} ]+$/u.test(label)) return line;
  const value = line.slice(end + 2);
  const subject = label.replace(/ ?\bSummary$/iu, "");
  if (subject !== label && (!subject || /: |[.!?]$/u.test(value))) return value;
  return `${subject.charAt(0)}${subject.slice(1).toLowerCase()}: ${value}`;
}

/** Preview fields that describe the approval, not what the action does; the outside-root read gets its own sentence. */
const DESCRIPTIVE_FIELDS: readonly string[] = ["toolName", "reviewKind", "rememberFacts", "outsideRootRead"];
const LINKED_IDS = ["sessionId", "turnId", "taskId", "workspaceId"] as const;

interface PlainField {
  label: string;
  type: "string" | "number" | "boolean";
  tools: readonly string[];
}

/**
 * The only fields the row prints although the evidence does not: settings and places that are never secret. The
 * Gateway's preview leaves other arguments out on purpose (it hides cookie, storage and credential values), so any
 * name not listed here sends the request to its review, unprinted. `tools` are the ones whose executor uses the field:
 * for any other tool the row would state something that does not happen.
 */
const PLAIN_FIELDS: ReadonlyMap<string, PlainField> = new Map<string, PlainField>([
  ["cwd", { label: "Working directory", type: "string", tools: ["shell.exec", "tests.run", "lint.run", "build.run"] }],
  ["timeoutMs", { label: "Timeout (ms)", type: "number", tools: ["shell.exec"] }],
  ["recursive", { label: "Recursive", type: "boolean", tools: ["fs.delete"] }],
  ["limit", { label: "Limit", type: "number", tools: ["browser.search"] }],
  ["maxResults", { label: "Maximum results", type: "number", tools: ["browser.search"] }],
  ["maxChars", { label: "Maximum characters", type: "number", tools: ["browser.navigate"] }],
  ["backend", { label: "Backend", type: "string", tools: ["browser.search", "browser.navigate"] }],
]);

/** Arguments the Gateway's preview shows under another field, by tool ("*" is every tool). */
const SHOWN_AS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "*": { url: "target", host: "target" },
  "browser.search": { query: "input" },
  "browser.errand": { goal: "input" },
  "desktop.errand": { goal: "input" },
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
    const line = plainLine(approval.kind, key, value);
    if (!line) return null;
    lines.add(line);
  }
  for (const [key, value] of Object.entries(payload)) {
    // An empty argument can be the whole point (an empty file), so only an absent one is left out.
    if (value === undefined || isLinkedId(approval, key, value)) continue;
    if (!isEmpty(preview[key])) {
      // The preview's own field is shown above, so the argument only has to be the same.
      if (JSON.stringify(preview[key]) !== JSON.stringify(value)) return null;
      continue;
    }
    if (isShownAs(approval, key, value)) continue;
    const line = plainLine(approval.kind, key, value);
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

function plainLine(tool: string, key: string, value: unknown): string | undefined {
  const field = PLAIN_FIELDS.get(key);
  return field?.tools.includes(tool) && value !== "" && typeof value === field.type
    ? `${field.label}: ${String(value)}`
    : undefined;
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}
