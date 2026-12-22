import type { ApprovalRequest } from "@goatcitadel/contracts";

/** What the Gateway's approval read puts in place of text that looks like a secret (contracts `secret-redaction`). */
const MASK = "[REDACTED]";

/**
 * Whether the Gateway masked part of a code request. It masks by pattern, so `const token = await read(path)` loses its
 * call, while the run uses the original: a masked request is not the exact code, and must not be approved from here.
 */
export function codeRequestIsMasked(approval: Pick<ApprovalRequest, "payload">): boolean {
  return JSON.stringify(approval.payload ?? {}).includes(MASK);
}
