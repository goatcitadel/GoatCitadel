// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import { freshReadsActive } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refuseNetwork } from "../../../test/refuse-network";
import { __resetInboxApprovalAttemptsForTests } from "./inbox-approval-attempts";
import { InboxApprovalDetail } from "./InboxApprovalDetail";

// The real decision bar runs here; only the network is replaced.
const api = vi.hoisted(() => ({
  fetchApproval: vi.fn(),
  fetchApprovalReplay: vi.fn(),
  resolveApproval: vi.fn(),
  fetchCodeModeReadiness: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: api.fetchApproval,
  fetchApprovalReplay: api.fetchApprovalReplay,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  resolveApproval: api.resolveApproval,
  fetchCodeModeReadiness: api.fetchCodeModeReadiness,
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "default", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [] })),
}));
refuseNetwork();

const READY = { enabled: true, sandboxEnabled: true, sandboxSupported: true, canRun: true };
const OFF = { enabled: false, sandboxEnabled: true, sandboxSupported: true, canRun: false, reason: "code_mode_off" };
const SANDBOX_OFF = { ...READY, sandboxEnabled: false, canRun: false, reason: "sandbox_off" };
const UNSUPPORTED = { ...READY, sandboxSupported: false, canRun: false, reason: "sandbox_unsupported" };

const record = (extra: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: "approval-a",
  kind: "code_mode.request",
  riskLevel: "caution",
  status: "pending",
  payload: {
    goal: "count the pages",
    source: "const doc = await open(input.path);\nreturn doc.pages;",
    reads: ["docs/plan.pdf", "docs/notes.txt"],
    input: { path: "docs/plan.pdf" },
  },
  // What the policy engine writes for this tool (engine.code-mode-request.test.ts): nothing about the code itself.
  preview: { toolName: "code_mode.request", sessionId: "s" },
  linkage: { workspaceId: "default", sessionId: "s", toolName: "code_mode.request" },
  createdAt: "2026-12-21T00:00:00Z",
  explanationStatus: "not_requested",
  ...extra,
});
const item: OperatorInboxItem = {
  id: "approval:approval-a",
  kind: "approval",
  group: "needs_decision",
  title: "Run code",
  summary: "Review the requested action.",
  createdAt: "2026-12-21T00:00:00Z",
  source: { workspaceId: "default", approvalId: "approval-a", sessionId: "s", toolName: "code_mode.request" },
  href: "/inbox",
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  api.fetchApproval.mockResolvedValue(record());
  api.fetchCodeModeReadiness.mockResolvedValue(READY);
  api.resolveApproval.mockImplementation(async (_id: string, decision: string) => ({
    approval: record({ status: decision === "approve" ? "approved" : "rejected" }),
    effects: [],
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  __resetInboxApprovalAttemptsForTests();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
const click = (label: string) => act(async () => button(label)!.click());
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
const until = async (check: () => void) => {
  for (let pass = 0; pass < 100; pass += 1) {
    try {
      return check();
    } catch {
      await settle();
    }
  }
  check();
};
const render = (selected: OperatorInboxItem = item, focusAction?: "approve") =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InboxApprovalDetail
          item={selected}
          workspaceId="default"
          focusAction={focusAction}
          onDecision={() => undefined}
        />
      </QueryClientProvider>,
    ),
  );
const switchLink = () => [...container.querySelectorAll("a")].find((a) => a.textContent?.startsWith("Turn it on"));

it("shows one exact document query and its target above the shared decisions", async () => {
  const toolName = "docs.search";
  const query = "team offsite  retrospective";
  const target = "Documents in the tutorial workspace";
  api.fetchApproval.mockResolvedValue(
    record({
      kind: toolName,
      riskLevel: "safe",
      payload: { query },
      preview: { reviewKind: "knowledge.operation", toolName, query, target },
      explanationStatus: "completed",
      explanation: {
        summary: "Find previous meeting notes.",
        riskExplanation: "The assistant will read matching passages.",
        generatedAt: "2026-12-21T00:00:00Z",
      },
      linkage: { workspaceId: "default", sessionId: "s", toolName },
    }),
  );
  await render({ ...item, source: { ...item.source, toolName } });
  await until(() => expect(button("Approve once")).toBeDefined());
  const preview = container.querySelector('[aria-label="Action preview"]')!;
  expect(container.querySelector("h3")?.textContent).toBe("Search workspace documents?");
  expect(container.textContent?.split(query)).toHaveLength(2);
  expect(container.textContent?.split(target)).toHaveLength(2);
  expect(preview.textContent).toContain("Read only");
  expect(preview.textContent).not.toContain("Model explanation");
  expect(container.textContent?.split("Find previous meeting notes.")).toHaveLength(2);
  expect(container.querySelector("details")?.textContent).toContain("The assistant will read matching passages.");
  expect(preview.compareDocumentPosition(button("Approve once")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(button("Deny")).toBeDefined();
  expect(api.resolveApproval).not.toHaveBeenCalled();
});

describe("a Chat code request in the Inbox detail panel", { timeout: 30_000 }, () => {
  it("approves in one click while Code Mode is on", async () => {
    await render();
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(container.textContent).not.toMatch(/Code Mode is off|Checking Code Mode/);
    await click("Approve once");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve"));
  });

  it("shows the goal, the files read, the input and the code in full before it offers approve", async () => {
    await render();
    await until(() => expect(button("Approve once")).toBeDefined());
    const review = container.querySelector('[aria-label="Approval scope and consequences"]')!;
    expect(review.textContent).toContain("Goal: count the pages");
    expect(review.textContent).toContain("Reads: docs/plan.pdf, docs/notes.txt");
    expect(review.textContent).toContain('Input: {"path":"docs/plan.pdf"}');
    const code = [...review.querySelectorAll("pre")].find((pre) => pre.textContent === record().payload.source)!;
    // Not folded away: the operator sees the code without opening anything, above the button.
    expect(code.closest("details")?.open).toBe(true);
    expect(code.compareDocumentPosition(button("Approve once")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it.each([
    ["no code", { goal: "count the pages" }],
    ["no goal", { source: "return 2;" }],
    ["nothing", {}],
  ])("offers only Deny when the request carries %s, whatever its preview says", async (_name, payload) => {
    api.fetchApproval.mockResolvedValue(record({ payload, preview: { title: "Run code to count the pages" } }));
    await render();
    await until(() => expect(container.textContent).toContain("The exact action preview is unavailable."));
    await until(() => expect(container.textContent).toContain("Code Mode is on."));
    expect(button("Approve once")).toBeUndefined();
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
  });

  it.each([
    ["code", { source: "const token = [REDACTED];" }],
    ["input", { input: { token: "[REDACTED]" } }],
    ["reads", { reads: ["[REDACTED]"] }],
    ["goal", { goal: "use [REDACTED]" }],
    ["code, naming the variable", { source: "const key = [REDACTED_ENV:API_KEY];" }],
    ["code, in lower case", { source: "const key = [redacted];" }],
  ])("offers only Deny, and says why, when the Gateway masked part of the %s", async (_name, masked) => {
    api.fetchApproval.mockResolvedValue(record({ payload: { ...record().payload, ...masked } }));
    await render();
    await until(() => expect(container.textContent).toContain("Code Mode is on."));
    await until(() => expect(container.textContent).toContain("Consequence:"));
    expect(container.textContent).toContain("Part of this request is hidden because it looks like a secret");
    expect(button("Approve once")).toBeUndefined();
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
  });

  it.each([
    ["Code Mode is off, so this code can't run yet.", OFF, "#feature-switch-code-mode"],
    [
      "The Code Mode restricted sandbox is off, so this code can't run yet.",
      SANDBOX_OFF,
      "#feature-switch-code-mode-host-sandbox",
    ],
    ["This computer can't run Code Mode.", UNSUPPORTED, undefined],
  ])("withholds approve, says why, and still denies: %s", async (line, readiness, anchor) => {
    api.fetchCodeModeReadiness.mockResolvedValue(readiness);
    await render();
    await until(() => expect(container.textContent).toContain(line));
    await until(() => expect(button("Deny")).toBeDefined());
    expect(button("Approve once")).toBeUndefined();
    expect(switchLink()?.pathname).toBe(anchor && "/settings/advanced");
    expect(switchLink()?.hash).toBe(anchor);
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
  });

  it("withholds approve but keeps Deny while Code Mode is still being checked", async () => {
    let answer!: (value: unknown) => void;
    api.fetchCodeModeReadiness.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    // An answer from an earlier request does not count.
    client.setQueryData(["code-mode", "readiness"], READY);
    await render();
    await until(() => expect(button("Deny")).toBeDefined());
    expect(container.textContent).toContain("Checking Code Mode…");
    expect(button("Approve once")).toBeUndefined();
    await act(async () => answer(READY));
    await until(() => expect(button("Approve once")).toBeDefined());
  });

  it("denies while Code Mode is still being checked", async () => {
    api.fetchCodeModeReadiness.mockReturnValue(new Promise(() => undefined));
    await render();
    await until(() => expect(button("Deny")).toBeDefined());
    expect(container.textContent).toContain("Checking Code Mode…");
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
  });

  it("asks afresh at the click, never joining a readiness read that was already on its way", async () => {
    await render();
    await until(() => expect(button("Approve once")).toBeDefined());
    const fresh: boolean[] = [];
    api.fetchCodeModeReadiness.mockImplementation(async () => {
      fresh.push(freshReadsActive());
      return READY;
    });
    await click("Approve once");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve"));
    expect(fresh[0]).toBe(true);
  });

  it.each([1, 2])("never approves on the older answer when newer reads replace the click's own: %i", async (times) => {
    await render();
    await until(() => expect(button("Approve once")).toBeDefined());
    let answer!: (value: unknown) => void;
    api.fetchCodeModeReadiness.mockClear();
    api.fetchCodeModeReadiness.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await click("Approve once");
    await until(() => expect(api.fetchCodeModeReadiness).toHaveBeenCalledTimes(1));
    for (let replaced = 1; replaced <= times; replaced += 1) {
      await act(async () => void client.invalidateQueries({ queryKey: ["code-mode", "readiness"] }));
      await until(() => expect(api.fetchCodeModeReadiness.mock.calls.length).toBeGreaterThan(replaced));
    }
    await settle();
    expect(api.resolveApproval).not.toHaveBeenCalled();
    await act(async () => answer(OFF));
    await until(() => expect(container.textContent).toContain("nothing was sent"));
    expect(api.resolveApproval).not.toHaveBeenCalled();
  });

  it("withholds approve when Code Mode can't be checked, and offers it once a new check succeeds", async () => {
    api.fetchCodeModeReadiness.mockRejectedValue(new Error("offline"));
    await render();
    await until(() => expect(container.textContent).toContain("Couldn't check Code Mode."));
    await until(() => expect(button("Deny")).toBeDefined());
    expect(button("Approve once")).toBeUndefined();
    api.fetchCodeModeReadiness.mockResolvedValue(READY);
    button("Try again")!.focus();
    await click("Try again");
    await until(() => expect(button("Approve once")).toBeDefined());
    // The button that was pressed is gone, so focus stays in the panel instead of falling to the page.
    expect(container.contains(document.activeElement)).toBe(true);
  });

  it("sends nothing when Code Mode was switched off after the panel was shown", async () => {
    await render();
    await until(() => expect(button("Approve once")).toBeDefined());
    api.fetchCodeModeReadiness.mockResolvedValue(OFF);
    await click("Approve once");
    await until(() => expect(container.textContent).toContain("nothing was sent"));
    expect(api.resolveApproval).not.toHaveBeenCalled();
    await until(() => expect(container.textContent).toContain("Code Mode is off, so this code can't run yet."));
    expect(button("Approve once")).toBeUndefined();
    // The second press of a double-click on Approve lands on Deny, which took its place, and does nothing.
    await act(async () => {
      button("Deny")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });
    await settle();
    expect(api.resolveApproval).not.toHaveBeenCalled();
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
  });

  it("sends nothing when Code Mode can't be checked at the click", async () => {
    await render();
    await until(() => expect(button("Approve once")).toBeDefined());
    api.fetchCodeModeReadiness.mockRejectedValue(new Error("offline"));
    await click("Approve once");
    await until(() => expect(button("Try again")).toBeDefined());
    expect(api.resolveApproval).not.toHaveBeenCalled();
    expect(button("Deny")).toBeDefined();
  });

  it("moves the approve shortcut's focus to Approve once Code Mode is known to be on", async () => {
    let answer!: (value: unknown) => void;
    api.fetchCodeModeReadiness.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await render(item, "approve");
    await until(() => expect(button("Deny")).toBeDefined());
    await settle();
    await act(async () => answer(READY));
    await until(() => expect(document.activeElement).toBe(button("Approve once")));
  });

  it("recognises the request by its record when the list did not name its tool", async () => {
    api.fetchCodeModeReadiness.mockResolvedValue(OFF);
    await render({ ...item, source: { ...item.source, toolName: undefined } });
    await until(() => expect(container.textContent).toContain("Code Mode is off"));
    expect(button("Approve once")).toBeUndefined();
  });

  it("does not ask about Code Mode for other requests", async () => {
    const shell = record({
      kind: "shell.exec",
      payload: { command: "pnpm test" },
      preview: { toolName: "shell.exec", command: "pnpm test" },
      linkage: { workspaceId: "default", sessionId: "s", toolName: "shell.exec" },
    });
    api.fetchApproval.mockResolvedValue(shell);
    await render({ ...item, source: { ...item.source, toolName: "shell.exec" } });
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(api.fetchCodeModeReadiness).not.toHaveBeenCalled();
  });
});

describe("a change request in the Inbox detail panel", { timeout: 30_000 }, () => {
  const changeItem = { ...item, source: { ...item.source, toolName: "change.request" } };
  // The policy engine's preview (change-request-approval-preview.ts): the intent is listed only in `requestSummary`.
  const changeRequest = (requestSummary?: Array<{ label: string; value: string }>) =>
    record({
      kind: "change.request",
      riskLevel: "safe",
      payload: { intent: { kind: "provider_connection", providerId: "google" } },
      preview: {
        reviewKind: "change.request",
        toolName: "change.request",
        sessionId: "s",
        ...(requestSummary ? { requestSummary } : {}),
      },
      linkage: { workspaceId: "default", sessionId: "s", toolName: "change.request" },
    });

  it("offers approve below the requested change, without asking about Code Mode", async () => {
    api.fetchApproval.mockResolvedValue(
      changeRequest([
        { label: "Kind", value: "provider_connection" },
        { label: "Provider id", value: "google" },
      ]),
    );
    await render(changeItem);
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(container.textContent).toContain("Provider id: google");
    expect(container.textContent).toContain("never confirms or applies the change");
    expect(api.fetchCodeModeReadiness).not.toHaveBeenCalled();
    await click("Approve once");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve"));
  });

  it.each(["[REDACTED].example.com", "[redacted]"])(
    "offers only Deny, and says why, when it lists %s",
    async (value) => {
      api.fetchApproval.mockResolvedValue(changeRequest([{ label: "Provider id", value }]));
      await render(changeItem);
      await until(() => expect(container.textContent).toContain("Consequence:"));
      expect(container.textContent).toContain("Part of this request is hidden because it looks like a secret");
      expect(button("Approve once")).toBeUndefined();
      await click("Deny");
      await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
    },
  );

  it("offers approve when only the raw arguments are masked and the list shows the whole change", async () => {
    const listed = changeRequest([{ label: "Provider id", value: "google" }]);
    api.fetchApproval.mockResolvedValue({ ...listed, payload: { intent: "[REDACTED]" } });
    await render(changeItem);
    await until(() => expect(button("Approve once")).toBeDefined());
  });

  it("offers only Deny when the change could not be listed exactly", async () => {
    api.fetchApproval.mockResolvedValue(changeRequest());
    await render(changeItem);
    await until(() => expect(container.textContent).toContain("The exact action preview is unavailable."));
    expect(button("Approve once")).toBeUndefined();
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "reject"));
  });
});
