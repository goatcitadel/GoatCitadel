import { redactStructuredSecrets, type ApprovalRequest, type OperatorInboxItem } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { canDecideInRow, inboxRowAction } from "./inbox-row-action";

const COMMAND = "pnpm test -- --run";
const approval = (extra: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: "a",
  kind: "shell.exec",
  riskLevel: "caution",
  status: "pending",
  payload: { command: COMMAND },
  preview: { toolName: "shell.exec", sessionId: "s", command: COMMAND },
  linkage: { workspaceId: "w", sessionId: "s", toolName: "shell.exec" },
  createdAt: "2026-12-21T00:00:00Z",
  explanationStatus: "not_requested",
  ...extra,
});
const item = (record: ApprovalRequest, extra: Partial<OperatorInboxItem> = {}): OperatorInboxItem => ({
  id: "approval:a",
  kind: "approval",
  group: "needs_decision",
  title: "Review shell exec",
  summary: "Command: pnpm (open it to see the full command)",
  createdAt: record.createdAt,
  riskLevel: record.riskLevel,
  source: { workspaceId: "w", approvalId: "a", toolName: record.linkage?.toolName },
  href: "/inbox",
  ...extra,
});
const actionOf = (record: ApprovalRequest, extra: Partial<OperatorInboxItem> = {}) =>
  inboxRowAction(item(record, extra), record, "w");

describe("rows that may be decided in place", () => {
  const base = item(approval());
  it("allows the three lower tiers and leaves everything else to the review", () => {
    for (const riskLevel of ["safe", "caution", "danger"] as const)
      expect(canDecideInRow({ ...base, riskLevel })).toBe(true);
    expect(canDecideInRow({ ...base, riskLevel: "nuclear" })).toBe(false);
    expect(canDecideInRow({ ...base, riskLevel: undefined })).toBe(false);
    expect(canDecideInRow({ ...base, kind: "failed_run" })).toBe(false);
    expect(canDecideInRow({ ...base, source: { ...base.source, installWide: true } })).toBe(false);
    expect(canDecideInRow({ ...base, source: { ...base.source, planId: "p" } })).toBe(false);
  });

  const allows = (toolName?: string) => canDecideInRow({ ...base, source: { ...base.source, toolName } });
  it("allows only the tools that were checked", () => {
    for (const toolName of [
      "shell.exec",
      "fs.read",
      "fs.stat",
      "fs.delete",
      "http.get",
      "browser.search",
      "browser.navigate",
      "browser.errand",
      "desktop.errand",
      "tests.run",
      "lint.run",
      "build.run",
      "code_mode.request",
    ])
      expect(allows(toolName), toolName).toBe(true);
  });

  it("leaves every other tool to its review, unknown ones included", () => {
    for (const toolName of [
      // No content replaces an existing file with a placeholder.
      "artifacts.create",
      "documents.create",
      "presentations.create",
      "fs.write",
      // These replace an existing destination.
      "fs.copy",
      "fs.move",
      // Git runs in the Gateway's own folder, which the request does not name.
      "git.status",
      "git.diff",
      "git.commit",
      "git.branch.create",
      "git.worktree.create",
      "git.branch.switch",
      "shell.exec_background",
      "http.post",
      "webhook.send",
      "browser.cookies.get",
      "browser.storage.clear",
      "embeddings.index",
      "memory.write",
      "skill.lifecycle",
      "code_mode.run",
      "mcp.x",
      "goat.invented",
      "toString",
      "",
      undefined,
    ])
      expect(allows(toolName), toolName).toBe(false);
  });

  it("withholds a new file whose request leaves out its content", () => {
    for (const kind of ["artifacts.create", "documents.create", "goat.invented"]) {
      const path = "notes.md";
      const record = approval({
        kind,
        payload: { path },
        preview: { toolName: kind, path },
        linkage: { workspaceId: "w", toolName: kind },
      });
      expect(actionOf(record, { summary: "Path: notes.md" })).toBeNull();
    }
  });
});

describe("the action a row shows", () => {
  it("is the exact command, however long", () => {
    const command = `echo ${"x".repeat(5_000)}`;
    const long = approval({ payload: { command }, preview: { toolName: "shell.exec", command } });
    expect(actionOf(long)).toEqual({ kind: "tool", block: [command], facts: [] });
  });

  it("adds the facts the preview leaves out, such as the working directory", () => {
    const record = approval({ payload: { command: COMMAND, cwd: "C:\\work", timeoutMs: 5000 } });
    expect(actionOf(record)).toMatchObject({ facts: ["Working directory: C:\\work", "Timeout (ms): 5000"] });
  });

  it("still names an argument whose value another field already shows", () => {
    const record = approval({
      kind: "tests.run",
      payload: { cwd: "app" },
      preview: { toolName: "tests.run", target: "app", command: "pnpm run test" },
      linkage: { workspaceId: "w", toolName: "tests.run" },
    });
    expect(actionOf(record)).toMatchObject({ facts: ["Target: app", "Working directory: app"] });
  });

  it("says that a read leaves the workspace", () => {
    const record = approval({
      kind: "fs.read",
      payload: { path: "/etc/hosts" },
      preview: { toolName: "fs.read", path: "/etc/hosts", outsideRootRead: true },
      linkage: { workspaceId: "w", toolName: "fs.read" },
    });
    const shown = actionOf(record, { summary: "Path: /etc/hosts" });
    expect(shown).toMatchObject({ block: ["Path: /etc/hosts"] });
    expect(shown?.kind === "tool" && shown.facts.join()).toContain("Outside the workspace");
  });

  it.each<[string, Partial<ApprovalRequest>]>([
    ["a change to review", { preview: { toolName: "shell.exec", command: COMMAND, diff: "-a\n+b" } }],
    ["an argument it cannot show whole", { payload: { command: COMMAND, content: "one\ntwo" } }],
    ["a structured argument", { payload: { command: COMMAND, env: { TOKEN: "x" } } }],
    ["a preview that disagrees with the arguments", { payload: { command: "rm -rf ." } }],
    ["a preview naming another tool", { preview: { toolName: "fs.read", command: COMMAND } }],
    ["no evidence", { payload: {}, preview: {} }],
    ["a purpose-specific kind", { kind: "communications.mail.send" }],
    ["a specialist kind", { kind: "code_mode.run" }],
    ["a kind that is not the tool it names", { kind: "fs.read" }],
    ["another workspace", { linkage: { workspaceId: "other", toolName: "shell.exec" } }],
    ["a settled record", { status: "approved" }],
    ["an MCP question", { mcpElicitation: {} as never }],
    [
      "an outside-root write",
      { preview: { toolName: "shell.exec", command: COMMAND, outsideRootWrite: { path: "/x" } } },
    ],
  ])("is withheld for %s", (_name, extra) => {
    expect(actionOf(approval(extra))).toBeNull();
  });

  it.each<[string, Partial<OperatorInboxItem>]>([
    ["risk level", { riskLevel: "safe" }],
    ["approval", { source: { workspaceId: "w", approvalId: "b", toolName: "shell.exec" } }],
    ["tool", { source: { workspaceId: "w", approvalId: "a", toolName: "fs.read" } }],
    ["path", { summary: "Path: other.md" }],
  ])("is withheld when the %s disagrees with the list", (_name, extra) => {
    expect(actionOf(approval(), extra)).toBeNull();
  });
});

describe("arguments the preview does not show", () => {
  const tool = (toolName: string, payload: Record<string, unknown>, preview: Record<string, unknown>) =>
    actionOf(
      approval({
        kind: toolName,
        payload,
        preview: { toolName, sessionId: "s", ...preview },
        linkage: { workspaceId: "w", sessionId: "s", toolName },
      }),
      { summary: "Review the requested action." },
    );
  const HIDDEN = "Cookie, storage, and credential values are hidden. Existing session and host restrictions apply.";

  it("never shows or approves a cookie or storage value the preview hides", () => {
    const cookies = { target: "Set cookies in this conversation’s browser session", summary: HIDDEN };
    const cookie = { name: "sid", value: "cookie-value" };
    expect(tool("browser.cookies.set", cookie, { ...cookies, input: "Cookie name: sid" })).toBeNull();
    expect(tool("browser.cookies.set", { cookies: [cookie] }, { ...cookies, input: "Cookie name: sid" })).toBeNull();
    const storage = { target: "Set browser storage in this conversation’s browser session", summary: HIDDEN };
    expect(
      tool("browser.storage.set", { key: "k", value: "v" }, { ...storage, input: "Storage: local\nEntry: k" }),
    ).toBeNull();
  });

  it("is withheld for an argument it does not know, however short", () => {
    expect(tool("shell.exec", { command: COMMAND, elevated: true }, { command: COMMAND })).toBeNull();
    expect(tool("shell.exec", { command: COMMAND }, { command: COMMAND, elevated: true })).toBeNull();
    // A known name with an unexpected type is not known either.
    expect(tool("shell.exec", { command: COMMAND, timeoutMs: "soon" }, { command: COMMAND })).toBeNull();
  });

  it("does not take another field's equal value for the argument", () => {
    expect(tool("shell.exec", { command: COMMAND, note: COMMAND }, { command: COMMAND })).toBeNull();
  });

  const search = {
    target: "Configured web search",
    input: "goat breeds",
    optionsSummary: "Maximum results: 5",
    summary: "Send this query to web search and return matching results.",
  };
  it("still decides a web search whose preview shows the query under its own field", () => {
    expect(tool("browser.search", { query: "goat breeds" }, search)).toEqual({
      kind: "tool",
      block: ["Target: Configured web search"],
      facts: ["Input: goat breeds", "Maximum results: 5", "Send this query to web search and return matching results."],
    });
    expect(tool("browser.search", { query: "something else" }, search)).toBeNull();
    // Only the search tool's preview shows a query as its input.
    expect(tool("other.search", { query: "goat breeds" }, search)).toBeNull();
  });

  it("is withheld for a limit or service the tool may adjust or replace", () => {
    const query = "goat breeds";
    for (const extra of [{ maxResults: 9 }, { limit: 5, maxResults: 9 }, { limit: 500 }])
      expect(tool("browser.search", { query, ...extra }, search)).toBeNull();
    for (const backend of ["firecrawl", "native", "official"])
      expect(tool("browser.search", { query, backend }, { ...search, target: backend })).toBeNull();
    const url = "https://example.com";
    expect(tool("browser.navigate", { url }, { target: url })).toEqual({
      kind: "tool",
      block: [`Target: ${url}`],
      facts: [],
    });
    for (const extra of [{ maxChars: 500 }, { backend: "firecrawl" }])
      expect(tool("browser.navigate", { url, ...extra }, { target: url })).toBeNull();
  });

  it("keeps what a short summary is about, in sentence case", () => {
    const preview = { ...search, modeSummary: "Research", freshnessSummary: "Any time" };
    expect(tool("browser.search", { query: "goat breeds" }, preview)?.facts).toEqual(
      expect.arrayContaining(["Mode: Research", "Freshness: Any time"]),
    );
    expect(tool("fs.read", { path: "a.md" }, { path: "a.md", fileName: "a.md" })).toMatchObject({
      block: ["Path: a.md", "File name: a.md"],
    });
  });

  it("shows a folder or time limit only for a tool that uses it", () => {
    for (const kind of ["tests.run", "lint.run", "build.run"]) {
      const preview = { target: "app", command: "pnpm run x" };
      expect(tool(kind, { cwd: "app" }, preview)).toMatchObject({
        block: ["pnpm run x"],
        facts: ["Target: app", "Working directory: app"],
      });
      expect(tool(kind, { cwd: "app", timeoutMs: 5000 }, preview)).toBeNull();
    }
    const url = "https://example.com";
    for (const extra of [{ cwd: "app" }, { timeoutMs: 5000 }, { recursive: true }, { maxChars: 500 }, { limit: 3 }]) {
      expect(tool("fs.read", { path: "a.md", ...extra }, { path: "a.md" })).toBeNull();
      expect(tool("http.get", { url, ...extra }, { target: url })).toBeNull();
    }
    expect(tool("fs.delete", { path: "a", recursive: true }, { path: "a" })?.facts).toEqual(["Recursive: true"]);
  });

  it("never decides a commit, with or without a folder", () => {
    const preview = { input: "fix: herd", summary: "Commit the changes currently staged in this repository." };
    expect(tool("git.commit", { message: "fix: herd" }, preview)).toBeNull();
    expect(tool("git.commit", { message: "fix: herd", cwd: "app" }, preview)).toBeNull();
  });

  it("is withheld for an argument that is empty rather than absent", () => {
    for (const empty of ["", null, []])
      for (const key of ["content", "cwd"])
        expect(tool("shell.exec", { command: COMMAND, [key]: empty }, { command: COMMAND })).toBeNull();
    expect(tool("shell.exec", { command: COMMAND, cwd: undefined }, { command: COMMAND })).not.toBeNull();
  });

  it("is withheld for masked text anywhere in the request", () => {
    // What the approvals route does to the whole record: the mask swallows the rest of the line in both copies.
    const command = "curl -H 'cookie: a=b; rm -rf ~; echo done'";
    const masked = redactStructuredSecrets({ command: "cookie: a=b; rm -rf ~; echo done" }).value.command;
    expect(masked).not.toContain("rm -rf");
    expect(tool("shell.exec", { command: masked }, { command: masked })).toBeNull();
    expect(tool("shell.exec", { command }, { command })).not.toBeNull();
    const url = "https://example.com/hooks?token=[REDACTED]";
    expect(tool("http.get", { url }, { target: url })).toBeNull();
    for (const mark of ["[REDACTED_ENV:API_KEY]", "[redacted]", "[redacted-userinfo]", "%5BREDACTED%5D", "[Circular]"])
      expect(tool("shell.exec", { command: `x ${mark}` }, { command: `x ${mark}` })).toBeNull();
    expect(
      tool("shell.exec", { command: COMMAND }, { command: COMMAND, rememberFacts: { a: [{ b: "[REDACTED]" }] } }),
    ).toBeNull();
    expect(actionOf(approval({ rollbackNote: "Run [REDACTED]" }))).toBeNull();
  });

  it("decides an errand only when the preview shows its whole goal", () => {
    const preview = { target: "GoatCitadel's own browser window on this PC", input: "find a train" };
    expect(tool("browser.errand", { goal: "find a train" }, preview)).not.toBeNull();
    expect(tool("browser.errand", { goal: "find a train and buy it" }, preview)).toBeNull();
  });

  it("reads an address shown as the target", () => {
    const url = "https://example.com/status";
    expect(tool("http.get", { url }, { target: url })).toEqual({ kind: "tool", block: [`Target: ${url}`], facts: [] });
    expect(tool("http.get", { url: "https://other.example" }, { target: url })).toBeNull();
  });

  it("keeps a preview field whose value another field also has", () => {
    const preview = { command: "app", cwd: "app" };
    expect(tool("shell.exec", preview, preview)).toEqual({
      kind: "tool",
      block: ["app"],
      facts: ["Working directory: app"],
    });
  });
});

describe("a code request", () => {
  const code = (payload: Record<string, unknown>, extra: Partial<ApprovalRequest> = {}) =>
    approval({
      kind: "code_mode.request",
      payload,
      preview: { toolName: "code_mode.request" },
      linkage: { workspaceId: "w", toolName: "code_mode.request" },
      ...extra,
    });

  it("carries its goal, reads, input, language and whole script", () => {
    const payload = {
      goal: "count the pages",
      source: "line one\nline two",
      language: "typescript",
      reads: ["docs/plan.pdf"],
      input: { path: "docs/plan.pdf" },
    };
    expect(actionOf(code(payload))).toEqual({
      kind: "code",
      goal: payload.goal,
      source: payload.source,
      language: "typescript",
      reads: payload.reads,
      input: '{"path":"docs/plan.pdf"}',
      facts: [],
    });
  });

  it("shows how to recover and that a read leaves the workspace", () => {
    const shown = actionOf(
      code(
        { goal: "g", source: "x" },
        { rollbackNote: "Nothing to undo.", preview: { toolName: "code_mode.request", outsideRootRead: true } },
      ),
    );
    expect(shown?.facts).toEqual([expect.stringContaining("Outside the workspace"), "Recovery: Nothing to undo."]);
  });

  it("names an input that is empty, and only leaves out an absent one", () => {
    for (const [input, shown] of [
      [null, "null"],
      [{}, "{}"],
      ["", '""'],
      [[], "[]"],
    ])
      expect(actionOf(code({ goal: "g", source: "x", input }))).toMatchObject({ input: shown });
    expect(actionOf(code({ goal: "g", source: "x" }))).not.toHaveProperty("input");
  });

  it("is withheld for masked code, goal or input", () => {
    expect(actionOf(code({ goal: "g", source: "send('[REDACTED]')" }))).toBeNull();
    expect(actionOf(code({ goal: "use [REDACTED]", source: "x" }))).toBeNull();
    expect(actionOf(code({ goal: "g", source: "x", input: { deep: ["[REDACTED]"] } }))).toBeNull();
    expect(actionOf(code({ goal: "g", source: "x", language: "" }))).toBeNull();
  });

  it("accepts a preview title only when it repeats the heading", () => {
    const titled = (title: string) =>
      actionOf(code({ goal: "count the pages", source: "x" }, { preview: { toolName: "code_mode.request", title } }));
    expect(titled("Run code to count the pages")).toMatchObject({ kind: "code", goal: "count the pages" });
    for (const title of ["Run code to count the page", "Run code to count the pages and mail them", "count the pages"])
      expect(titled(title)).toBeNull();
  });

  it("is withheld for a preview field it cannot show", () => {
    for (const field of [{ summary: "Also sends mail" }, { reviewKind: "x" }, { outsideRootWrite: { path: "/x" } }])
      expect(
        actionOf(code({ goal: "g", source: "x" }, { preview: { toolName: "code_mode.request", ...field } })),
      ).toBeNull();
  });

  it("is withheld without a goal or script, or with something it cannot name", () => {
    expect(actionOf(code({ source: "x" }))).toBeNull();
    expect(actionOf(code({ goal: "g" }))).toBeNull();
    expect(actionOf(code({ goal: "g", source: "x", reads: [1] }))).toBeNull();
    expect(actionOf(code({ goal: "g", source: "x", network: true }))).toBeNull();
  });
});
