import type { ApprovalRequest } from "./approvals.js";

/** How far an approval may be remembered: not at all, for a set time, or until ended. */
export type ApprovalRememberability = "none" | "duration" | "repeat";

/** Reasons the policy engine records for asking every time, whatever the tool is. */
export const APPROVAL_REMEMBER_FLOORS = [
  "ward",
  "risky_arguments",
  "outside_root",
  "gateway_review",
  "unattended",
  "remote_peer",
  "untrusted_content",
  "remote_hardened",
] as const;
export type ApprovalRememberFloor = (typeof APPROVAL_REMEMBER_FLOORS)[number];

/**
 * Written by the policy engine when it raises the approval. The copy on the preview is for display:
 * hooks can change a preview, so the Gateway mints from the copy on the registration event.
 */
export interface ApprovalRememberFacts {
  floors: ApprovalRememberFloor[];
  /** The exact hosts this request reaches. */
  hosts?: string[];
  /** SHA-256 of the canonical JSON arguments. */
  argsSha256?: string;
}

export type RememberBinding = "tool" | "google_sign_in" | "page_host" | "search_hosts" | "arguments";

/** The only tools whose approvals can be remembered, and what each one is bound to. */
const REMEMBERABLE_TOOLS: ReadonlyMap<string, RememberBinding> = new Map([
  ["memory.search", "tool"],
  ["memory.read", "tool"],
  ["docs.search", "tool"],
  ["obsidian.search", "tool"],
  ["obsidian.read", "tool"],
  ["fs.read", "tool"],
  ["gmail.read", "google_sign_in"],
  ["calendar.list", "google_sign_in"],
  ["http.get", "page_host"],
  ["browser.navigate", "page_host"],
  ["browser.extract", "page_host"],
  ["browser.search", "search_hosts"],
  ["tests.run", "arguments"],
  ["lint.run", "arguments"],
  ["build.run", "arguments"],
  ["shell.exec", "arguments"],
]);

/** Danger-risk tools whose exact arguments may still be remembered. Every other one asks every time. */
const REMEMBERABLE_AT_DANGER: ReadonlySet<string> = new Set(["shell.exec"]);

/** Offered before the engine recorded facts, so approvals still pending from then keep their choices. */
const OFFERED_WITHOUT_FACTS: ReadonlySet<string> = new Set([
  "memory.search",
  "memory.read",
  "docs.search",
  "gmail.read",
  "calendar.list",
]);

export function rememberBindingFor(toolName: string): RememberBinding | undefined {
  return REMEMBERABLE_TOOLS.get(toolName);
}

/** The single decision on whether an approval can be remembered. Anything unlisted asks every time. */
export function classifyApprovalRememberability(
  approval: Pick<ApprovalRequest, "kind" | "riskLevel" | "preview" | "mcpElicitation">,
): ApprovalRememberability {
  const binding = rememberBindingFor(approval.kind);
  const riskAllows =
    approval.riskLevel === "safe" ||
    approval.riskLevel === "caution" ||
    (approval.riskLevel === "danger" && REMEMBERABLE_AT_DANGER.has(approval.kind));
  if (!binding || approval.mcpElicitation || !riskAllows) return "none";
  const recorded = approval.preview?.rememberFacts;
  const facts = recorded === undefined ? undefined : readApprovalRememberFacts(recorded);
  if (!facts && (recorded !== undefined || !OFFERED_WITHOUT_FACTS.has(approval.kind))) return "none";

  if (binding === "google_sign_in") {
    // Scheduled Google reads have their own allowance, limited to one Chat, sign-in and time.
    const blocked = facts?.floors.some((floor) => floor !== "unattended") ?? false;
    return !blocked && approval.preview.googleReadSignInBound === true ? "duration" : "none";
  }
  if (facts && facts.floors.length > 0) return "none";
  if (binding === "page_host") return facts?.hosts?.length === 1 ? "repeat" : "none";
  if (binding === "search_hosts") return facts?.hosts?.length ? "repeat" : "none";
  if (binding === "arguments") return facts?.argsSha256 ? "repeat" : "none";
  return "repeat";
}

/** Reads recorded facts. Anything malformed, or a floor this version does not know, reads as absent. */
export function readApprovalRememberFacts(value: unknown): ApprovalRememberFacts | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { floors, hosts, argsSha256 } = value as Record<string, unknown>;
  if (!Array.isArray(floors) || !floors.every(isRememberFloor)) return undefined;
  if (hosts !== undefined && (!Array.isArray(hosts) || !hosts.every(isExactHost))) return undefined;
  if (argsSha256 !== undefined && (typeof argsSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(argsSha256))) {
    return undefined;
  }
  return { floors, ...(hosts ? { hosts } : {}), ...(argsSha256 ? { argsSha256 } : {}) };
}

function isRememberFloor(value: unknown): value is ApprovalRememberFloor {
  return APPROVAL_REMEMBER_FLOORS.some((floor) => floor === value);
}

// A URL can parse to the host "*", which host matching reads as every site.
function isExactHost(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[*\s]/u.test(value);
}
