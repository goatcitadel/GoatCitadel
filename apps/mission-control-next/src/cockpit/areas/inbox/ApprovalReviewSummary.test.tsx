// @vitest-environment happy-dom
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { UiPreferencesProvider } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { ApprovalReviewSummary } from "./ApprovalReviewSummary";

const markup = (node: ReactElement) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

it("keeps complete long scope, targets, commands and consequences in the bounded ordinary review", () => {
  const token = "scope_" + "a".repeat(200);
  const command = `return "${token}";`;
  const record: ApprovalRequest = {
    approvalId: "a",
    kind: "tool_invoke",
    status: "pending",
    riskLevel: "danger",
    explanationStatus: "not_requested",
    payload: {},
    createdAt: "2026-01-01",
    linkage: { workspaceId: token, sessionId: `session_${token}` },
    preview: { targets: [`folder/${token}`], commands: [command], url: `https://example.invalid/${token}` },
    rollbackNote: `Recover ${token}`,
  };
  const host = document.createElement("div");
  host.innerHTML = markup(<ApprovalReviewSummary approval={record} workspaceId="fallback" />);
  const review = host.querySelector('section[aria-label="Approval scope and consequences"]')!;
  expect(review.classList.contains("wrap-anywhere")).toBe(true);
  expect(review.classList.contains("min-w-0")).toBe(true);
  // Raw workspace and conversation ids stay in technical details, which are off by default.
  expect(review.textContent).toContain("Another workspace · one linked conversation.");
  expect(review.textContent).not.toContain(`session_${token}`);
  expect(review.textContent).toContain(`folder/${token}`);
  expect(review.textContent).toContain(`https://example.invalid/${token}`);
  expect(review.textContent).toContain(`Recover ${token}`);
  expect(review.textContent).toContain("The decision alone does not show the work resumed or completed.");
  expect(review.querySelector("pre")?.textContent).toBe(`Commands: ${command}`);
  expect(review.querySelector("pre")?.classList.contains("max-w-full")).toBe(true);
});

it("shows a mail send approval's exact recipients, open message text and intent-only consequence", () => {
  const draft = {
    draftId: "d-1",
    accountId: "acct-a",
    to: ["a@example.test"],
    cc: [],
    bcc: ["hidden@example.test"],
    subject: "Status",
  };
  const record: ApprovalRequest = {
    approvalId: "a",
    kind: "communications.mail.send",
    status: "pending",
    riskLevel: "danger",
    explanationStatus: "not_requested",
    payload: { action: "mail_send", ...draft, bodyText: "Exact\n  body." },
    preview: {
      title: "Send mail draft",
      ...draft,
      execution: "Approving sends this exact message once through the connected account.",
    },
    linkage: { actionType: "communications.mail.send", connectorId: "acct-a", workspaceId: "workspace-mail" },
    createdAt: "2026-01-01",
  };
  const host = document.createElement("div");
  host.innerHTML = markup(<ApprovalReviewSummary approval={record} workspaceId="fallback" />);
  const review = host.querySelector('section[aria-label="Approval scope and consequences"]')!;
  expect(review.textContent).toContain("To: a@example.test");
  expect(review.textContent).toContain("Bcc: hidden@example.test");
  expect(review.textContent).toContain("Workspace workspace-mail.");
  expect(review.textContent).toContain(
    "Approving sends this exact message once through the connected account. GoatCitadel records the delivery outcome on the draft.",
  );
  const message = review.querySelector("details")!;
  expect(message.hasAttribute("open")).toBe(true);
  expect(message.querySelector("pre")?.textContent).toBe("Exact\n  body.");
});

it("shows the note and the text to be added before the one-click decision", () => {
  const record: ApprovalRequest = {
    approvalId: "n",
    kind: "obsidian.append",
    status: "pending",
    riskLevel: "caution",
    explanationStatus: "not_requested",
    payload: {},
    preview: {
      reviewKind: "content.operation",
      toolName: "obsidian.append",
      path: "Projects/Garden.md",
      summary: "Add this text to the end of the note “Projects/Garden” in your Obsidian vault.",
      textToAdd: "Plant the tulips on Monday.",
    },
    linkage: { workspaceId: "ws-1", toolName: "obsidian.append" },
    createdAt: "2026-01-01",
  };
  const host = document.createElement("div");
  host.innerHTML = markup(<ApprovalReviewSummary approval={record} workspaceId="ws-1" />);
  expect(host.textContent).toContain("Action: Add to note");
  expect(host.textContent).toContain("Path: Projects/Garden.md");
  const text = [...host.querySelectorAll("details")].find((item) => item.textContent?.startsWith("Text to add"));
  expect(text?.hasAttribute("open")).toBe(true);
  expect(text?.querySelector("pre")?.textContent).toBe("Plant the tulips on Monday.");
});

it("labels a memory review target once, keeps the exact title, and shows Gateway-written summaries without generated labels", () => {
  const record: ApprovalRequest = {
    approvalId: "m",
    kind: "memory.lifecycle.patch",
    status: "pending",
    riskLevel: "caution",
    explanationStatus: "not_requested",
    payload: {},
    createdAt: "2026-01-01",
    linkage: { workspaceId: "ws-1" },
    preview: {
      reviewKind: "memory.lifecycle.patch",
      target: "Owned memory A",
      scopeSummary: "Workspace: ws-1; namespace: notes",
      ttlSummary: "Requested TTL: 600 seconds",
      pinnedSummary: "Requested pinned state: unpinned",
    },
  };
  const host = document.createElement("div");
  host.innerHTML = markup(<ApprovalReviewSummary approval={record} workspaceId="fallback" />);
  const text = host.textContent ?? "";
  expect(text).toContain("Target: Owned memory A");
  expect(text).not.toContain("Target: Target:");
  expect(text).toContain("Requested TTL: 600 seconds");
  expect(text).not.toMatch(/(Ttl|Scope|Pinned) Summary/);

  const titled = { ...record, preview: { ...record.preview, target: "Target: launch plan" } } as ApprovalRequest;
  host.innerHTML = markup(<ApprovalReviewSummary approval={titled} workspaceId="fallback" />);
  // A user title that itself starts with "Target:" is shown exactly, after the one generated label.
  expect(host.textContent).toContain("Target: Target: launch plan");
  expect(host.textContent).not.toContain("Target: Target: Target:");
});

it("names the current workspace and shows expiry as a readable time, not an ISO string", () => {
  const record: ApprovalRequest = {
    approvalId: "e",
    kind: "tool_invoke",
    status: "pending",
    riskLevel: "safe",
    explanationStatus: "not_requested",
    payload: {},
    preview: {},
    createdAt: "2026-01-01",
    expiresAt: "2026-01-02T10:30:00.000Z",
    linkage: { workspaceId: "ws_current" },
  };
  const host = document.createElement("div");
  host.innerHTML = markup(<ApprovalReviewSummary approval={record} workspaceId="ws_current" />);
  const text = host.textContent ?? "";
  expect(text).toContain("Scope: This workspace.");
  expect(text).not.toContain("ws_current");
  expect(text).not.toContain("2026-01-02T10:30:00.000Z");
  expect(host.querySelector("time")?.getAttribute("dateTime")).toBe("2026-01-02T10:30:00.000Z");
});

describe("scope of an approval that belongs to no workspace", () => {
  const DETAILS_KEY = "goatcitadel.ui.technical_details.v1";
  beforeEach(() => localStorage.setItem(DETAILS_KEY, "true"));
  afterEach(() => localStorage.removeItem(DETAILS_KEY));

  const review = (approval: ApprovalRequest) => {
    const host = document.createElement("div");
    host.innerHTML = markup(
      <UiPreferencesProvider>
        <ApprovalReviewSummary approval={approval} workspaceId="ws_current" />
      </UiPreferencesProvider>,
    );
    const section = host.querySelector('section[aria-label="Approval scope and consequences"]')!;
    const scope = [...section.querySelectorAll("p")].find((node) => node.textContent?.startsWith("Scope:"));
    const identifiers = [...section.querySelectorAll("details")].find(
      (node) => node.querySelector("summary")?.textContent === "Scope identifiers",
    );
    return { text: section.textContent ?? "", scope: scope?.textContent, identifiers: identifiers?.textContent };
  };
  const bulkSkills: ApprovalRequest = {
    approvalId: "skills",
    kind: "skill.lifecycle",
    status: "pending",
    riskLevel: "caution",
    explanationStatus: "not_requested",
    payload: { action: "skill_state_bulk_set", state: "enabled", skillIds: ["planner", "notes"] },
    preview: {
      title: "Approve bulk skill state change",
      action: "skill_state_bulk_set",
      state: "enabled",
      skillCount: 2,
    },
    createdAt: "2026-01-01",
    expiresAt: "2026-01-02T10:30:00.000Z",
  };

  it("states every workspace on this install as the scope and leaves the workspace id out", () => {
    const { text, scope, identifiers } = review(bulkSkills);
    expect(scope).toBe("Scope: Every workspace on this install. This decision authorizes this request once.");
    expect(text).not.toContain("This workspace");
    expect(text).not.toContain("ws_current");
    expect(identifiers).toBe("Scope identifiersExpires 2026-01-02T10:30:00.000Z");
  });

  it("keeps a linked approval's workspace scope and identifiers", () => {
    const linked = { ...bulkSkills, kind: "tool_invoke", linkage: { workspaceId: "ws_current", sessionId: "sess-1" } };
    const { scope, identifiers } = review(linked);
    expect(scope).toBe("Scope: This workspace · one linked conversation. This decision authorizes this request once.");
    expect(identifiers).toBe(
      "Scope identifiersWorkspace ws_current · Conversation sess-1 · Expires 2026-01-02T10:30:00.000Z",
    );
  });
});

it("keeps the owner-written consequence when a model explanation arrives, and labels the model's text (#499)", () => {
  const base: ApprovalRequest = {
    approvalId: "a",
    kind: "tool_invoke",
    status: "pending",
    riskLevel: "caution",
    explanationStatus: "pending",
    payload: {},
    createdAt: "2026-10-24T17:30:25.275Z",
    linkage: { workspaceId: "fallback", toolName: "documents.create" },
    preview: { targets: ["Path: Sandbox_Test_Brief.pdf"] },
  };
  const render = (approval: ApprovalRequest) => {
    const host = document.createElement("div");
    host.innerHTML = markup(<ApprovalReviewSummary approval={approval} workspaceId="fallback" />);
    return host.querySelector('section[aria-label="Approval scope and consequences"]')!;
  };
  const consequence = (review: Element) =>
    [...review.querySelectorAll("p")].find((node) => node.textContent?.startsWith("Consequence:"))?.textContent;
  const before = consequence(render(base));
  const modelText = "This writes a new PDF into your workspace.";
  const after = render({
    ...base,
    explanationStatus: "completed",
    explanation: {
      summary: "Create a PDF",
      riskExplanation: modelText,
      generatedAt: "2026-10-24T17:30:31.000Z",
      providerId: "claude-code-cli",
      model: "claude-sonnet-5-5",
    },
  });
  expect(consequence(after)).toBe(before);
  expect(consequence(after)).not.toContain(modelText);
  const labelled = [...after.querySelectorAll("p")].find((node) => node.textContent?.includes(modelText));
  expect(labelled?.textContent).toMatch(/^Model explanation/);
});

it("uses an explanation GoatCitadel wrote itself, with no model, as the consequence (#543)", () => {
  const review = document.createElement("div");
  review.innerHTML = markup(
    <ApprovalReviewSummary
      workspaceId="fallback"
      approval={{
        approvalId: "a",
        kind: "change_plan_effect",
        status: "pending",
        riskLevel: "caution",
        explanationStatus: "completed",
        payload: {},
        createdAt: "2026-10-24T17:30:25.275Z",
        preview: {},
        explanation: {
          summary: "Turn off Claude Code CLI: reuse one process between tool steps",
          riskExplanation: "Turn it back on in Settings to undo.",
          generatedAt: "2026-10-24T17:30:25.275Z",
        },
      }}
    />,
  );
  const consequence = [...review.querySelectorAll("p")].find((node) => node.textContent?.startsWith("Consequence:"));
  expect(consequence?.textContent).toBe("Consequence: Turn it back on in Settings to undo.");
  expect(review.textContent).not.toContain("Model explanation");
});

it("says when a read approval reaches outside the workspace, and stays quiet for an ordinary read", () => {
  // Usability pass: an approved fs.read opened a system file, and its review looked like any workspace read.
  const read = (preview: Record<string, unknown>): ApprovalRequest => ({
    approvalId: "a",
    kind: "fs.read",
    status: "pending",
    riskLevel: "safe",
    explanationStatus: "not_requested",
    payload: { path: String(preview.path) },
    preview: { toolName: "fs.read", ...preview },
    linkage: { toolName: "fs.read", workspaceId: "w" },
    createdAt: "2026-01-01",
  });
  const text = (record: ApprovalRequest) => {
    const host = document.createElement("div");
    host.innerHTML = markup(<ApprovalReviewSummary approval={record} workspaceId="w" />);
    return host.querySelector('section[aria-label="Approval scope and consequences"]')!.textContent ?? "";
  };

  expect(text(read({ path: "/etc/hosts", outsideRootRead: true }))).toContain(
    "Outside the workspace: this reads a file outside the workspace and project folders.",
  );
  expect(text(read({ path: "notes.txt" }))).not.toContain("Outside the workspace");
});
