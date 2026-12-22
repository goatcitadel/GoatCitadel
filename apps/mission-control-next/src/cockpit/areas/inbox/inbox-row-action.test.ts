import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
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

  it("skips tools whose request always needs its own review", () => {
    for (const toolName of [
      "memory.write",
      "skill.lifecycle",
      "code_mode.run",
      "remote_worker.native_runtime",
      "mcp.x",
    ])
      expect(canDecideInRow({ ...base, source: { ...base.source, toolName } })).toBe(false);
    expect(canDecideInRow({ ...base, source: { ...base.source, toolName: "code_mode.request" } })).toBe(true);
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
      kind: "fs.move",
      payload: { path: "notes.md", from: "notes.md" },
      preview: { toolName: "fs.move", path: "notes.md" },
      linkage: { workspaceId: "w", toolName: "fs.move" },
    });
    expect(actionOf(record, { summary: "Path: notes.md" })).toMatchObject({ facts: ["From: notes.md"] });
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

describe("a code request", () => {
  const code = (payload: Record<string, unknown>) =>
    approval({
      kind: "code_mode.request",
      payload,
      preview: { toolName: "code_mode.request" },
      linkage: { workspaceId: "w", toolName: "code_mode.request" },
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
    });
  });

  it("is withheld without a goal or script, or with something it cannot name", () => {
    expect(actionOf(code({ source: "x" }))).toBeNull();
    expect(actionOf(code({ goal: "g" }))).toBeNull();
    expect(actionOf(code({ goal: "g", source: "x", reads: [1] }))).toBeNull();
    expect(actionOf(code({ goal: "g", source: "x", network: true }))).toBeNull();
  });
});
