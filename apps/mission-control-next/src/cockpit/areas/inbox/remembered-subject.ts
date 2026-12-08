import { readApprovalRememberFacts, rememberBindingFor, type ApprovalRequest } from "@goatcitadel/contracts";

/** What a remembered approval covers, in the words the operator sees before and after choosing it. */
export function rememberedSubject(approval: Pick<ApprovalRequest, "kind" | "preview">): string {
  const binding = rememberBindingFor(approval.kind);
  const hosts = readApprovalRememberFacts(approval.preview?.rememberFacts)?.hosts?.join(" and ");
  if (binding === "arguments") return "future calls to this tool with exactly the same settings";
  if (hosts && binding === "page_host") return `future calls to this tool on ${hosts}`;
  if (hosts && binding === "search_hosts") return `future web searches through ${hosts}`;
  return "future calls to this tool";
}
