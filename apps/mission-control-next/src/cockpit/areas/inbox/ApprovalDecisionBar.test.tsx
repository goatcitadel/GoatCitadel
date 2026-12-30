// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApprovalDecisionBar } from "./ApprovalDecisionBar";
import { __resetInboxApprovalAttemptsForTests } from "./inbox-approval-attempts";
import { refuseNetwork } from "../../../test/refuse-network";

const api = vi.hoisted(() => ({
  fetchApproval: vi.fn(),
  resolveApproval: vi.fn(),
  approveChatToolTemporarily: vi.fn(),
  approveChatToolRepeatedly: vi.fn(),
}));
const preferences = vi.hoisted(() => ({ activeWorkspaceId: "default", showTechnicalDetails: false }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ resolveApproval: api.resolveApproval }));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({ fetchApproval: api.fetchApproval }));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({
  approveChatToolTemporarily: api.approveChatToolTemporarily,
  approveChatToolRepeatedly: api.approveChatToolRepeatedly,
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => preferences }));
// The review summary names workspaces from the workspace list.
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [] })),
}));
refuseNetwork();

const approval: ApprovalRequest = {
  approvalId: "approval-a",
  kind: "file.write",
  riskLevel: "danger",
  status: "pending",
  payload: {},
  preview: { targets: ["workspace/note.txt"] },
  createdAt: "2026-09-28T00:00:00Z",
  explanationStatus: "pending",
};
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  __resetInboxApprovalAttemptsForTests();
  api.fetchApproval.mockReset().mockResolvedValue(approval);
  api.resolveApproval.mockReset();
  api.approveChatToolTemporarily.mockReset();
  api.approveChatToolRepeatedly.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find(
    (entry) => !entry.closest('[aria-hidden="true"]') && entry.textContent === label,
  )!;

const renderBar = async (record: ApprovalRequest, expiryShownNearby = false) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar
          approval={record}
          workspaceId="default"
          expiryShownNearby={expiryShownNearby}
          onResolved={vi.fn()}
          onInvalidated={vi.fn()}
        />
      </QueryClientProvider>,
    ),
  );

it("submits Time now once when only the Gateway observation time advances", async () => {
  const record: ApprovalRequest = {
    ...approval,
    kind: "time.now",
    riskLevel: "safe",
    preview: {
      reviewKind: "knowledge.operation",
      toolName: "time.now",
      target: "GoatCitadel runtime clock",
      summary: "Read the current time for this conversation.",
      source: "Current local time and UTC",
    },
    observedAt: "2026-09-28T01:00:00Z",
  };
  api.fetchApproval.mockResolvedValue({ ...record, observedAt: "2026-09-28T01:00:03Z" });
  api.resolveApproval.mockResolvedValue({ approval: { ...record, status: "approved" }, effects: [] });
  await renderBar(record);
  await act(async () => button("Approve once").click());
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledTimes(1));
});

it("reviews two planned Chat actions with one Approve once control", async () => {
  const record: ApprovalRequest = {
    ...approval,
    kind: "chat.tool_batch",
    riskLevel: "safe",
    preview: {
      reviewKind: "chat.tool_batch",
      reviewedSteps: [
        { title: "List files", input: "Workspace folder" },
        { title: "Inspect a file", input: "Workspace report.txt" },
      ],
    },
  };
  api.fetchApproval.mockResolvedValue(record);
  api.resolveApproval.mockResolvedValue({ approval: { ...record, status: "approved" }, effects: [] });
  await renderBar(record);
  expect(document.body.textContent).toContain("List files");
  expect(document.body.textContent).toContain("Inspect a file");
  expect(
    [...container.querySelectorAll("button")].filter((control) => control.textContent === "Approve once"),
  ).toHaveLength(1);
  await act(async () => button("Approve once").click());
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledTimes(1));
});

it("reviews a device access request with its device, address and expiry before the danger step", async () => {
  const record: ApprovalRequest = {
    ...approval,
    kind: "auth.device_access",
    preview: {
      title: "Allow new device access",
      requestId: "request-1",
      deviceLabel: "Pixel 8",
      deviceType: "mobile",
      platform: "Android",
      requestedIp: "127.0.0.1",
    },
    linkage: { correlationId: "corr-1", traceId: "trace-1", durableRunId: "run-1" },
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
  api.fetchApproval.mockResolvedValue(record);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar approval={record} workspaceId={null} onResolved={vi.fn()} onInvalidated={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Device name: Pixel 8"));
  expect(container.textContent).toContain("Action: Allow a device to connect");
  expect(container.textContent).toContain("Device type: Phone");
  expect(container.textContent).toContain("Platform: Android");
  expect(container.textContent).toContain("Connection seen from: This computer (127.0.0.1).");
  expect(container.textContent).toContain("Scope: Every workspace on this install.");
  expect(container.textContent).not.toContain("No expiry set");
  // Approve is offered, behind the danger review step, and nothing is sent until that review is confirmed.
  expect(button("Approve once")).toBeUndefined();
  await act(async () => button("Review danger approval").click());
  expect(document.body.querySelector("[role=dialog]")).not.toBeNull();
  expect(api.resolveApproval).not.toHaveBeenCalled();
});

it("denies in one neutral click, because denying is the safe choice", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar approval={approval} workspaceId="default" onResolved={vi.fn()} onInvalidated={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  const deny = button("Deny");
  expect(deny.className).toContain("bg-raised");
  expect(deny.className).not.toContain("text-status-failed");
  expect(button("Review danger approval").className).toContain("text-status-failed");
  api.resolveApproval.mockResolvedValue({ approval: { ...approval, status: "rejected" }, effects: [] });
  await act(async () => deny.click());
  expect(document.body.querySelector("[role=dialog]")).toBeNull();
  await vi.waitFor(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
});

it.each([
  { tool: "memory.search", preset: "8h", choice: "8 hours", subject: "Memory searches" },
  { tool: "memory.search", preset: "session", choice: "Allow until this chat ends", subject: "Memory searches" },
  {
    tool: "memory.search",
    preset: "workspace",
    choice: "Allow for 30 days in this workspace",
    subject: "Memory searches",
  },
  {
    tool: "http.get",
    preset: "workspace",
    choice: "Allow for 30 days in this workspace",
    subject: "Fetching from docs.example.com",
  },
  {
    tool: "tests.run",
    preset: "session",
    choice: "Allow until this chat ends",
    subject: "Test runs with exactly the same settings",
  },
  {
    tool: "calendar.list",
    preset: "7d",
    choice: "7 days",
    subject: "Calendar reads with the same Google sign-in",
  },
])("remembers $tool with one click on $choice", async ({ tool, preset, choice, subject }) => {
  const trigger = "More approval options";
  const rememberFacts = {
    "http.get": { floors: [], hosts: ["docs.example.com"] },
    "tests.run": { floors: [], argsSha256: "a".repeat(64) },
  }[tool];
  const calendar = tool === "calendar.list";
  const repeat = preset === "session" || preset === "workspace";
  const scopeRef = preset === "workspace" ? "default" : "chat-1";
  const record: ApprovalRequest = {
    ...approval,
    kind: tool,
    riskLevel: "safe",
    payload: calendar ? { connectionId: "test-google" } : { query: "notes" },
    preview: {
      reviewKind: "knowledge.operation",
      toolName: tool,
      ...(calendar
        ? { target: "Google Calendar events", source: "Google connection: test-google", googleReadSignInBound: true }
        : { query: "notes", target: "Memory" }),
      ...(rememberFacts ? { rememberFacts } : {}),
    },
    linkage: {
      actionType: "tool.invoke",
      toolName: tool,
      sessionId: "chat-1",
      workspaceId: "default",
      turnId: "turn-1",
    },
  };
  const onTemporaryGrantResolved = vi.fn();
  api.fetchApproval.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, status: "approved" });
  const approveAllowance = repeat ? api.approveChatToolRepeatedly : api.approveChatToolTemporarily;
  approveAllowance.mockResolvedValue({
    approvalId: record.approvalId,
    grant: {
      toolPattern: record.kind,
      decision: "allow",
      scope: preset === "workspace" ? "workspace" : "session",
      scopeRef,
      grantType: preset === "session" ? "persistent" : "ttl",
      expiresAt: preset === "session" ? undefined : "2099-01-01T00:00:00Z",
    },
  });
  const render = (sessionId: string) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ApprovalDecisionBar
            approval={record}
            workspaceId="default"
            sessionId={sessionId}
            onTemporaryGrantResolved={onTemporaryGrantResolved}
            onInvalidated={vi.fn()}
            onResolved={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
  await render("chat-2");
  expect(button(trigger)).toBeUndefined();
  await render("chat-1");
  expect(button("Approve once")).toBeDefined();
  expect(button("Deny")).toBeDefined();
  expect(button(trigger).closest('[aria-label="Approval decisions"]')).toBe(button("Deny").parentElement);
  expect(button(trigger).getAttribute("aria-expanded")).toBe("false");
  const choices = () => [...container.querySelectorAll<HTMLButtonElement>("button[data-allowance-choice]")];
  expect(choices()).toEqual([]);
  await act(async () => button(trigger).click());
  expect(button(trigger).getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector("select")).toBeNull();
  expect(choices().map((entry) => entry.textContent)).toEqual(
    calendar
      ? ["15 minutes", "1 hour", "8 hours", "24 hours", "7 days"]
      : [
          `Allow until this chat ends${subject}`,
          `Allow for 30 days in this workspace${subject}`,
          "15 minutes",
          "1 hour",
          "8 hours",
        ],
  );
  // What the timed choices cover is stated once beside them.
  expect(container.querySelector('[aria-label="Remember this approval"]')?.textContent).toContain(subject);
  expect(approveAllowance).not.toHaveBeenCalled();
  await act(async () =>
    choices()
      .find((entry) => entry.textContent?.startsWith(choice))!
      .click(),
  );
  await vi.waitFor(() =>
    expect(onTemporaryGrantResolved).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(
          `^Approved and remembered: ${subject} in this ${preset === "workspace" ? "workspace" : "chat"}, until ${preset === "session" ? "you end it" : ".*(2098|2099)"}`,
        ),
      ),
      expect.objectContaining({ scopeRef }),
    ),
  );
  expect(approveAllowance).toHaveBeenCalledExactlyOnceWith("chat-1", record.approvalId, preset);
  expect(api.resolveApproval).not.toHaveBeenCalled();
});

it.each([
  { why: "a shell command", kind: "shell.exec", riskLevel: "danger" as const, rememberFacts: { floors: [] } },
  { why: "a file change", kind: "fs.write", riskLevel: "caution" as const, rememberFacts: { floors: [] } },
  {
    why: "a page read after outside content",
    kind: "http.get",
    riskLevel: "safe" as const,
    rememberFacts: { floors: ["untrusted_content"], hosts: ["docs.example.com"] },
  },
])("hides the remember choices for $why", async ({ kind, riskLevel, rememberFacts }) => {
  const record: ApprovalRequest = {
    ...approval,
    kind,
    riskLevel,
    preview: { ...approval.preview, toolName: kind, rememberFacts },
    linkage: {
      actionType: "tool.invoke",
      toolName: kind,
      sessionId: "chat-1",
      workspaceId: "default",
      turnId: "turn-1",
    },
  };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar
          approval={record}
          workspaceId="default"
          sessionId="chat-1"
          onTemporaryGrantResolved={vi.fn()}
          onInvalidated={vi.fn()}
          onResolved={vi.fn()}
        />
      </QueryClientProvider>,
    ),
  );
  expect(button("Deny")).toBeDefined();
  expect(button("More approval options")).toBeUndefined();
});

it("shows Expired before the missing-preview message", async () => {
  await renderBar({ ...approval, preview: {}, expiresAt: "2020-01-01T00:00:00Z" });
  expect(document.body.textContent).toContain("has expired and can no longer be decided");
  expect(document.body.textContent).not.toContain("can't be decided yet");
});

it("treats a malformed expiresAt as not expired, as the list does", async () => {
  await renderBar({ ...approval, expiresAt: "not-a-date" });
  expect(button("Deny")).toBeDefined();
  expect(document.body.textContent).not.toContain("has expired");
});

it("leaves the expiry to a surrounding view that states it, and states the disclaimer once", async () => {
  await renderBar({ ...approval, expiresAt: "2099-01-01T00:00:00Z" }, true);
  const text = document.body.textContent ?? "";
  expect(text).not.toContain("Expiry:");
  expect(text.split(/does not prove the action ran/).length - 1).toBe(1);
});

it("shows the expiry itself where nothing around it does (Library, Chat)", async () => {
  await renderBar({ ...approval, expiresAt: "2099-01-01T00:00:00Z" });
  expect(document.body.textContent).toContain("Expiry:");
});

/** A skill switch change as the Gateway asks for it: danger, and linked to no workspace. */
const skillApproval: ApprovalRequest = {
  approvalId: "5f0b6d2e-6c1a-4d3e-9b7a-2f1e0c9d8b7a",
  kind: "skill.lifecycle",
  riskLevel: "danger",
  status: "pending",
  payload: {
    skillLifecycle: {
      schemaVersion: "goatcitadel.skill-lifecycle-approval.v1",
      scopeKind: "global",
      subjectKind: "skill",
      subjectId: "planner",
      action: "skill_state_set",
      requestSha256: "a".repeat(64),
      expectedStateSha256: "b".repeat(64),
    },
    request: {
      schemaVersion: "goatcitadel.skill-lifecycle-request-envelope.v1",
      requesterId: "operator",
      mutation: { skillId: "planner", state: "enabled", note: null },
    },
  },
  preview: {
    title: "Approve skill state change",
    action: "skill_state_set",
    skillId: "planner",
    state: "enabled",
    currentState: "disabled",
  },
  createdAt: "2026-10-29T10:00:00Z",
  expiresAt: "2099-01-01T00:00:00Z",
  explanationStatus: "not_requested",
};

const renderDecision = (record: ApprovalRequest, workspaceId: string | null, onResolved = vi.fn()) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar
          compact
          reviewedInPlace
          approval={record}
          workspaceId={workspaceId}
          onResolved={onResolved}
          onInvalidated={vi.fn()}
        />
      </QueryClientProvider>,
    ),
  );

it("reads a skill approval without a workspace and approves it in one click", async () => {
  api.fetchApproval.mockResolvedValue(skillApproval);
  api.resolveApproval.mockResolvedValue({
    approval: { ...skillApproval, status: "approved", resolvedBy: "operator", resolvedAt: "2026-10-29T10:01:00Z" },
    effects: [],
  });
  const onResolved = vi.fn();
  await renderDecision(skillApproval, null, onResolved);
  expect(document.body.textContent).not.toContain("The selected workspace changed");

  await vi.waitFor(() => expect(button("Approve once")).toBeDefined());
  await act(async () => button("Approve once").click());
  await vi.waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
  // The check before deciding reads the approval without a workspace: scoped to one, it would not be found.
  expect(api.fetchApproval).toHaveBeenCalledExactlyOnceWith(skillApproval.approvalId, {});
  expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith(skillApproval.approvalId, "approve");
  expect(onResolved).toHaveBeenCalledTimes(1);
  expect(document.body.querySelector("[role=dialog]")).toBeNull();
});

it("leaves Settings approvals scoped to their workspace", async () => {
  const workspaceApproval: ApprovalRequest = { ...approval, riskLevel: "caution" };
  api.resolveApproval.mockResolvedValue({ approval: { ...workspaceApproval, status: "approved" }, effects: [] });
  api.fetchApproval.mockResolvedValue(workspaceApproval);
  const onResolved = vi.fn();
  await renderDecision(workspaceApproval, "default", onResolved);
  await act(async () => button("Approve once").click());
  await vi.waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
  expect(api.fetchApproval).toHaveBeenCalledExactlyOnceWith("approval-a", { workspaceId: "default" });
  expect(onResolved).toHaveBeenCalledTimes(1);

  // An approval the workspace can't find is not decided, whatever its id.
  const path = "/api/v1/approvals/approval-a";
  const missing = new ApiRequestError("missing", { kind: "http", method: "GET", path, status: 404 });
  api.fetchApproval.mockReset().mockRejectedValue(missing);
  api.resolveApproval.mockReset();
  __resetInboxApprovalAttemptsForTests();
  await act(async () => root.render(null));
  await renderDecision(workspaceApproval, "default");
  await act(async () => button("Approve once").click());
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("This approval changed or is no longer in the current pending queue."),
  );
  expect(api.resolveApproval).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("This approval changed or is no longer in the current pending queue.");
});

/** A Settings change plan's effect approval, as the Gateway writes it: linked to the default workspace only. */
const settingsApproval: ApprovalRequest = {
  ...approval,
  kind: "change_plan_effect",
  riskLevel: "caution",
  payload: {
    planId: "plan-1",
    targetOwnerId: "runtime_settings",
    targetResourceId: "feature:claudeCliWarmContinuationEnabled",
  },
  preview: {
    title: "Turn off Claude Code CLI: reuse one process between tool steps",
    summary: "s",
    impact: "i",
    risk: "caution",
  },
  linkage: { workspaceId: "default", actionType: "change_plan_effect", operatorId: "operator" },
};

const renderSettingsDecision = (record: ApprovalRequest, installationSetting: boolean | undefined) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar
          compact
          reviewedInPlace
          installationSetting={installationSetting}
          approval={record}
          workspaceId="default"
          onResolved={vi.fn()}
          onInvalidated={vi.fn()}
        />
      </QueryClientProvider>,
    ),
  );

it("decides an install-wide Settings approval in place while another workspace is selected", async () => {
  preferences.activeWorkspaceId = "verification";
  try {
    api.fetchApproval.mockResolvedValue(settingsApproval);
    api.resolveApproval.mockResolvedValue({ approval: { ...settingsApproval, status: "approved" }, effects: [] });
    const onResolved = vi.fn();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ApprovalDecisionBar
            compact
            reviewedInPlace
            installationSetting
            approval={settingsApproval}
            workspaceId="default"
            onResolved={onResolved}
            onInvalidated={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
    expect(document.body.textContent).not.toContain("The selected workspace changed");
    await vi.waitFor(() => expect(button("Approve once")).toBeDefined());
    await act(async () => button("Approve once").click());
    await vi.waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    // The read and the decision stay scoped to the workspace the approval was created in.
    expect(api.fetchApproval).toHaveBeenCalledExactlyOnceWith("approval-a", { workspaceId: "default" });
    expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve");
  } finally {
    preferences.activeWorkspaceId = "default";
  }
});

it.each<[string, ApprovalRequest, boolean | undefined]>([
  ["the caller did not opt in", settingsApproval, undefined],
  ["the caller opted out", settingsApproval, false],
  ["it is not a change plan effect", { ...settingsApproval, kind: "file.write" }, true],
  [
    "it is linked to another workspace",
    { ...settingsApproval, linkage: { ...settingsApproval.linkage!, workspaceId: "ws-b" } },
    true,
  ],
  ["it carries a session", { ...settingsApproval, linkage: { ...settingsApproval.linkage!, sessionId: "s-1" } }, true],
  ["it carries a turn", { ...settingsApproval, linkage: { ...settingsApproval.linkage!, turnId: "t-1" } }, true],
  [
    "its target owner is not the runtime settings",
    { ...settingsApproval, payload: { ...settingsApproval.payload, targetOwnerId: "capability_plugins" } },
    true,
  ],
])("still refuses another workspace's approval when %s", async (_label, record, installationSetting) => {
  preferences.activeWorkspaceId = "verification";
  try {
    await renderSettingsDecision(record, installationSetting);
    expect(document.body.textContent).toContain("The selected workspace changed");
    expect(button("Approve once")).toBeUndefined();
  } finally {
    preferences.activeWorkspaceId = "default";
  }
});

it("still refuses an opted-in Settings approval when the bar's own workspace is not the default one", async () => {
  preferences.activeWorkspaceId = "verification";
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ApprovalDecisionBar
            compact
            reviewedInPlace
            installationSetting
            approval={settingsApproval}
            workspaceId="ws-c"
            onResolved={vi.fn()}
            onInvalidated={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
    expect(document.body.textContent).toContain("The selected workspace changed");
  } finally {
    preferences.activeWorkspaceId = "default";
  }
});

it("keeps its own divided block outside the Inbox row", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ApprovalDecisionBar
          compact
          approval={approval}
          workspaceId="default"
          onResolved={vi.fn()}
          onInvalidated={vi.fn()}
        />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(button("Deny")).toBeDefined());
  const group = container.querySelector('[aria-label="Approval decisions"]')!;
  expect(group.className).toBe("flex flex-wrap gap-2");
  expect(group.parentElement!.className).toBe("space-y-2 border-t border-line-subtle pt-3");
});
