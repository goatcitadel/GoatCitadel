import { describe, expect, it } from "vitest";
import {
  APPROVAL_REMEMBER_FLOORS,
  classifyApprovalRememberability,
  type ApprovalRememberFacts,
} from "./approval-rememberability.js";
import { canOfferChatToolGrant, canOfferChatToolRepeatGrant, type ApprovalRequest } from "./approvals.js";

const ARGS_SHA256 = "a".repeat(64);

function approval(
  kind: string,
  facts?: Partial<ApprovalRememberFacts>,
  overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  return {
    approvalId: "approval-1",
    kind,
    riskLevel: "caution",
    status: "pending",
    payload: {},
    preview: { toolName: kind, ...(facts ? { rememberFacts: { floors: [], ...facts } } : {}) },
    linkage: { actionType: "tool.invoke", toolName: kind, sessionId: "s", workspaceId: "w", turnId: "t" },
    createdAt: "2026-12-07T00:00:00.000Z",
    explanationStatus: "not_requested",
    ...overrides,
  };
}

const page = { hosts: ["docs.example.com"] };

describe("rememberability floor table", () => {
  it.each([
    ["memory.search", {}, "repeat"],
    ["memory.read", {}, "repeat"],
    ["docs.search", {}, "repeat"],
    ["obsidian.search", {}, "repeat"],
    ["obsidian.read", {}, "repeat"],
    ["http.get", page, "repeat"],
    ["browser.navigate", page, "repeat"],
    ["browser.extract", page, "repeat"],
    ["browser.search", { hosts: ["api.parallel.ai", "api.search.brave.com"] }, "repeat"],
    ["tests.run", { argsSha256: ARGS_SHA256 }, "repeat"],
    ["lint.run", { argsSha256: ARGS_SHA256 }, "repeat"],
    ["build.run", { argsSha256: ARGS_SHA256 }, "repeat"],
    ["fs.read", {}, "repeat"],
  ] satisfies [string, Partial<ApprovalRememberFacts>, string][])("%s can be remembered", (kind, facts, expected) => {
    expect(classifyApprovalRememberability(approval(kind, facts))).toBe(expected);
  });

  it.each(APPROVAL_REMEMBER_FLOORS)("the %s floor is never remembered", (floor) => {
    expect(classifyApprovalRememberability(approval("http.get", { ...page, floors: [floor] }))).toBe("none");
    expect(classifyApprovalRememberability(approval("memory.search", { floors: [floor] }))).toBe("none");
  });

  it.each([
    "code_mode.run",
    "code_mode.request",
    "chat.tool_batch",
    "fs.write",
    "fs.delete",
    "shell.exec_background",
    "git.commit",
    "http.post",
    "gmail.send",
    "smtp.send",
    "channel.send",
    "webhook.send",
    "memory.write",
    "memory.upsert",
    "obsidian.append",
    "change.request",
    "mcp.invoke",
    "skill.install",
    "future.tool",
    "constructor",
  ])("%s is never remembered", (kind) => {
    expect(classifyApprovalRememberability(approval(kind, { ...page, argsSha256: ARGS_SHA256 }))).toBe("none");
  });

  it.each(["danger", "nuclear"] as const)("%s risk is never remembered", (riskLevel) => {
    expect(classifyApprovalRememberability(approval("http.get", page, { riskLevel }))).toBe("none");
  });

  it("a shell command is remembered at danger risk only, bound to its arguments, and never when it asks every time", () => {
    const shell = (facts: Partial<ApprovalRememberFacts>, riskLevel: ApprovalRequest["riskLevel"] = "danger") =>
      classifyApprovalRememberability(approval("shell.exec", facts, { riskLevel }));
    expect(shell({ argsSha256: ARGS_SHA256 })).toBe("repeat");
    expect(shell({})).toBe("none");
    expect(shell({ argsSha256: ARGS_SHA256, floors: ["risky_arguments"] })).toBe("none");
    expect(shell({ argsSha256: ARGS_SHA256 }, "nuclear")).toBe("none");
  });

  it("an MCP question is never remembered", () => {
    const mcpElicitation = {} as NonNullable<ApprovalRequest["mcpElicitation"]>;
    expect(classifyApprovalRememberability(approval("memory.search", {}, { mcpElicitation }))).toBe("none");
  });

  it.each([[[]], [["*"]], [["*.example.com"]], [["a.example.com", "b.example.com"]], [[""]]])(
    "a page read needs one exact host, not %j",
    (hosts) => {
      expect(classifyApprovalRememberability(approval("http.get", { hosts }))).toBe("none");
    },
  );

  it("a search needs its provider hosts and a command needs its argument hash", () => {
    expect(classifyApprovalRememberability(approval("browser.search", {}))).toBe("none");
    expect(classifyApprovalRememberability(approval("tests.run", {}))).toBe("none");
    expect(classifyApprovalRememberability(approval("tests.run", { argsSha256: "short" }))).toBe("none");
  });

  it("missing or malformed facts are refused, except for the reads already offered", () => {
    expect(classifyApprovalRememberability(approval("http.get"))).toBe("none");
    expect(classifyApprovalRememberability(approval("fs.read"))).toBe("none");
    expect(classifyApprovalRememberability(approval("memory.search"))).toBe("repeat");
    for (const rememberFacts of [null, {}, { floors: "ward" }, { floors: ["new_floor"] }]) {
      const preview = { toolName: "memory.search", rememberFacts };
      expect(classifyApprovalRememberability(approval("memory.search", undefined, { preview }))).toBe("none");
    }
  });

  it("Google reads stay time-limited and bound to a sign-in", () => {
    const bound = (floors: ApprovalRememberFacts["floors"] = []) =>
      approval("gmail.read", undefined, {
        preview: { toolName: "gmail.read", googleReadSignInBound: true, rememberFacts: { floors } },
      });
    expect(classifyApprovalRememberability(bound())).toBe("duration");
    // Scheduled Google reads have their own allowance, limited to one Chat, sign-in and time.
    expect(classifyApprovalRememberability(bound(["unattended"]))).toBe("duration");
    expect(classifyApprovalRememberability(bound(["unattended", "ward"]))).toBe("none");
    expect(classifyApprovalRememberability(approval("gmail.read", {}))).toBe("none");
  });
});

describe("Chat allowance offers", () => {
  it("follow the classifier and the approval's own Chat", () => {
    const request = approval("http.get", page);
    expect(canOfferChatToolGrant(request, "s", "w")).toBe(true);
    expect(canOfferChatToolRepeatGrant(request, "s", "w")).toBe(true);
    expect(canOfferChatToolGrant(request, "other", "w")).toBe(false);
    expect(canOfferChatToolRepeatGrant(request, "s", "other")).toBe(false);
    expect(canOfferChatToolGrant(approval("shell.exec", {}), "s", "w")).toBe(false);
    expect(canOfferChatToolGrant({ ...request, status: "approved" }, "s", "w")).toBe(false);
  });
});
