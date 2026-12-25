import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, ToolGrantCreateInput, ToolGrantRecord } from "@goatcitadel/contracts";
import { resolveChatToolApproval, type ApprovalLifecycleHost } from "./approval-lifecycle-service.js";
import { WORKSPACE_REMEMBERED_GRANT_MS } from "./chat-remembered-approval.js";

const SEARCH_HOSTS = ["api.parallel.ai", "api.search.brave.com"];
const HASH = "a".repeat(64);

function setup(
  toolName: string,
  options: {
    riskLevel?: ApprovalRequest["riskLevel"];
    facts?: Record<string, unknown>;
    previewFacts?: Record<string, unknown>;
    grants?: ToolGrantRecord[];
    shellCommandsOn?: boolean;
  } = {},
) {
  const approval = {
    approvalId: "approval-1",
    kind: toolName,
    riskLevel: options.riskLevel ?? "caution",
    status: "pending",
    payload: { sessionId: "session-1" },
    preview: { toolName, ...(options.previewFacts ? { rememberFacts: options.previewFacts } : {}) },
    linkage: {
      sessionId: "session-1",
      workspaceId: "workspace-1",
      turnId: "turn-1",
      toolName,
      actionType: "tool.invoke",
    },
    createdAt: "2026-12-07T00:00:00.000Z",
    explanationStatus: "not_requested",
  } as ApprovalRequest;
  const createGrant = vi.fn(async (input: ToolGrantCreateInput, _ttlMs?: number) => ({
    ...input,
    grantId: "grant-new",
    createdAt: "2026-12-07T00:00:00.000Z",
  }));
  const revokeGrant = vi.fn(async () => true);
  const resolveApproval = vi.fn(async () => ({
    approval: { ...approval, status: "approved" },
    resolutionEffects: { chatTurnResume: { resumed: true, turnId: "turn-1" } },
  }));
  const publishRealtime = vi.fn(async () => undefined);
  const host = {
    storage: {
      approvals: { get: async () => approval },
      approvalEvents: {
        listByApprovalId: async () => [
          {
            eventType: "pending_action_registered",
            payload: options.facts ? { rememberFacts: options.facts } : {},
          },
        ],
      },
      chatInlineApprovals: { get: async () => undefined, upsert: async () => undefined },
      chatToolRuns: { findByApprovalId: async () => ({ turnId: "turn-1", toolName }) },
      chatSessionMeta: { get: async () => ({ workspaceId: "workspace-1" }) },
      runImmediateTransaction: async (callback: () => unknown) => await callback(),
    },
    policyEngine: {
      describeOutsideRootWriteApproval: async () => undefined,
      lockActiveGrantsForReplacement: async () => options.grants ?? [],
      createGrant,
      revokeGrant,
    },
    resolveApproval,
    publishRealtime,
    shellCommandsInChatOn: async () => options.shellCommandsOn ?? true,
  } as unknown as ApprovalLifecycleHost;
  const approve = (allowScope: "once" | "session" | "workspace") =>
    resolveChatToolApproval(host, "session-1", "approval-1", "approve", { allowScope, resolvedBy: "operator" });
  return { approve, createGrant, revokeGrant, resolveApproval, publishRealtime };
}

const held = (overrides: Partial<ToolGrantRecord>): ToolGrantRecord => ({
  grantId: "grant-old",
  toolPattern: "http.get",
  decision: "allow",
  scope: "workspace",
  scopeRef: "workspace-1",
  grantType: "ttl",
  constraints: { allowedHosts: ["docs.example.com"] },
  createdBy: "operator",
  createdAt: "2026-11-20T00:00:00.000Z",
  sourceApprovalId: "approval-0",
  ...overrides,
});
const PAGE_FACTS = { floors: [], hosts: ["docs.example.com"] };

describe("remembering a Chat approval", () => {
  it.each([
    ["scoped-beyond-once nuclear approval mints no grant", "http.get", "nuclear", PAGE_FACTS],
    ["a shell command with no recorded facts", "shell.exec", "danger", undefined],
    ["a shell command that asks every time", "shell.exec", "danger", { floors: ["risky_arguments"], argsSha256: HASH }],
    ["a Gmail read is never remembered without a time limit", "gmail.read", "safe", { floors: [] }],
    ["a page read in a scheduled run", "http.get", "caution", { ...PAGE_FACTS, floors: ["unattended"] }],
    ["a page read with no recorded facts", "http.get", "caution", undefined],
  ] as const)("%s", async (_label, toolName, riskLevel, facts) => {
    const test = setup(toolName, { riskLevel, facts });
    for (const scope of ["session", "workspace"] as const) {
      await expect(test.approve(scope)).rejects.toThrow("can't be remembered");
    }
    expect(test.resolveApproval).not.toHaveBeenCalled();
    expect(test.createGrant).not.toHaveBeenCalled();
    await expect(test.approve("once")).resolves.toMatchObject({ allowScope: "once", resumed: true });
    expect(test.createGrant).not.toHaveBeenCalled();
  });

  it("uses the facts the engine registered, not the ones on the preview", async () => {
    const forged = { floors: [], hosts: ["evil.test"] };
    const blocked = setup("http.get", { facts: { ...PAGE_FACTS, floors: ["ward"] }, previewFacts: forged });
    await expect(blocked.approve("session")).rejects.toThrow("can't be remembered");
    const allowed = setup("http.get", { facts: PAGE_FACTS, previewFacts: forged });
    await allowed.approve("session");
    expect(allowed.createGrant.mock.calls[0]?.[0].constraints).toEqual({ allowedHosts: ["docs.example.com"] });
  });

  it("does not remember a shell command once the setting is off, even if it was on when the command asked", async () => {
    const facts = { floors: [], argsSha256: HASH };
    const off = setup("shell.exec", { riskLevel: "danger", facts, shellCommandsOn: false });
    for (const scope of ["session", "workspace"] as const)
      await expect(off.approve(scope)).rejects.toThrow("Shell commands in Chat are turned off");
    expect(off.resolveApproval).not.toHaveBeenCalled();
    expect(off.createGrant).not.toHaveBeenCalled();
    const page = setup("http.get", { facts: PAGE_FACTS, shellCommandsOn: false });
    await page.approve("session");
    expect(page.createGrant).toHaveBeenCalledOnce();
  });

  it("remembers one exact shell command, for the chat or for 30 days in the workspace", async () => {
    const facts = { floors: [], argsSha256: HASH };
    const { approve, createGrant } = setup("shell.exec", { riskLevel: "danger", facts });
    await approve("session");
    expect(createGrant.mock.calls[0]?.[0]).toMatchObject({ grantType: "persistent", argsSha256: HASH });
    await approve("workspace");
    expect(createGrant.mock.calls[1]).toEqual([
      expect.objectContaining({ toolPattern: "shell.exec", scope: "workspace", argsSha256: HASH }),
      WORKSPACE_REMEMBERED_GRANT_MS,
    ]);
  });

  it("workspace grant expires after 30 days", async () => {
    const { approve, createGrant } = setup("http.get", { facts: PAGE_FACTS });
    await approve("workspace");
    expect(WORKSPACE_REMEMBERED_GRANT_MS).toBe(2_592_000_000);
    expect(createGrant).toHaveBeenCalledExactlyOnceWith(
      {
        toolPattern: "http.get",
        decision: "allow",
        scope: "workspace",
        scopeRef: "workspace-1",
        createdBy: "operator",
        sourceApprovalId: "approval-1",
        constraints: { allowedHosts: ["docs.example.com"] },
      },
      WORKSPACE_REMEMBERED_GRANT_MS,
    );
  });

  it("a Chat grant lasts until it is ended", async () => {
    const { approve, createGrant } = setup("tests.run", { facts: { floors: [], argsSha256: HASH } });
    await approve("session");
    expect(createGrant).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scope: "session", scopeRef: "session-1", grantType: "persistent", argsSha256: HASH }),
    );
  });

  it("official search keeps its exact hosts", async () => {
    const { approve, createGrant } = setup("browser.search", { facts: { floors: [], hosts: SEARCH_HOSTS } });
    await approve("workspace");
    expect(createGrant.mock.calls[0]?.[0].constraints).toEqual({ allowedHosts: SEARCH_HOSTS });
  });

  it("remembering again renews the 30 days", async () => {
    const { approve, createGrant, revokeGrant, publishRealtime } = setup("http.get", {
      facts: PAGE_FACTS,
      grants: [
        held({}),
        held({ grantId: "other-site", constraints: { allowedHosts: ["other.example.com"] } }),
        held({ grantId: "operator-made", sourceApprovalId: undefined }),
        held({ grantId: "other-tool", toolPattern: "browser.navigate" }),
      ],
    });
    const result = await approve("workspace");
    expect(result.grant?.grantId).toBe("grant-new");
    expect(createGrant).toHaveBeenCalledWith(expect.anything(), WORKSPACE_REMEMBERED_GRANT_MS);
    expect(revokeGrant).toHaveBeenCalledExactlyOnceWith("grant-old", "operator");
    expect(publishRealtime).toHaveBeenCalledWith(
      "system",
      "tools",
      expect.objectContaining({ type: "tool_grant_revoked", grantId: "grant-old" }),
    );
  });

  it("reports a failed save while the approval stands", async () => {
    const { approve, createGrant, resolveApproval } = setup("http.get", { facts: PAGE_FACTS });
    const secret = `Bearer ${"a1B2".repeat(10)}`;
    createGrant.mockRejectedValueOnce(new Error(`disk full ${secret}`));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const result = await approve("session");
    expect(resolveApproval).toHaveBeenCalledOnce();
    expect(result.grant).toBeUndefined();
    expect(result.grantError).toBe("This request was approved, but the approval could not be remembered.");
    const logged = stderr.mock.calls.map(([line]) => String(line)).join("");
    stderr.mockRestore();
    expect(logged).toContain("approval-1");
    expect(logged).toContain("disk full");
    expect(logged).not.toContain(secret);
  });
});
