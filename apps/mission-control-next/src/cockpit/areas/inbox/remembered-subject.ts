import { readApprovalRememberFacts, type ApprovalRequest, type ToolGrantRecord } from "@goatcitadel/contracts";

const SUBJECTS: Readonly<Record<string, string>> = {
  "memory.search": "Memory searches",
  "memory.read": "Memory reads",
  "docs.search": "Document searches",
  "obsidian.search": "Obsidian note searches",
  "obsidian.read": "Obsidian note reads",
  "fs.read": "File reads in trusted folders",
  "gmail.read": "Gmail reads with the same Google sign-in",
  "calendar.list": "Calendar reads with the same Google sign-in",
  "tests.run": "Test runs",
  "lint.run": "Lint runs",
  "build.run": "Builds",
};

/** Tools remembered for exact sites: the words before the site, and the words when no site was recorded. */
const SITE_SUBJECTS: Readonly<Record<string, readonly [onSite: string, anySite: string]>> = {
  "http.get": ["Fetching from", "Fetching web addresses"],
  "browser.navigate": ["Opening pages on", "Opening web pages"],
  "browser.extract": ["Reading pages on", "Reading web pages"],
  "browser.search": ["Web searches through", "Web searches"],
};

function describeSubject(toolName: string, hosts: readonly string[] | undefined, exactArguments: boolean): string {
  if (toolName === "shell.exec") return "One exact shell command";
  const site = SITE_SUBJECTS[toolName];
  if (site) return hosts?.length ? `${site[0]} ${hosts.join(" and ")}` : site[1];
  const subject = SUBJECTS[toolName] ?? toolName;
  return exactArguments ? `${subject} with exactly the same settings` : subject;
}

/** What remembering this approval would cover, in the words the operator sees before and after choosing it. */
export function rememberedSubject(approval: Pick<ApprovalRequest, "kind" | "preview">): string {
  const facts = readApprovalRememberFacts(approval.preview?.rememberFacts);
  return describeSubject(approval.kind, facts?.hosts, Boolean(facts?.argsSha256));
}

/** The same words for a recorded grant. A limit the grant does not record is never claimed. */
export function rememberedGrantSubject(
  grant: Pick<ToolGrantRecord, "toolPattern" | "constraints" | "argsSha256" | "rememberedCommand">,
): string {
  if (grant.rememberedCommand) return grant.rememberedCommand.command;
  const folders = grant.constraints?.writeRoots;
  if (folders?.length) return `${grant.toolPattern} in ${folders.join(" and ")}`;
  return describeSubject(grant.toolPattern, grant.constraints?.allowedHosts, Boolean(grant.argsSha256));
}
