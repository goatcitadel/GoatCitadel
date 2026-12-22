// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import { freshReadsActive } from "@goatcitadel/mission-control-shared/api/fresh-reads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refuseNetwork } from "../../../test/refuse-network";
import {
  __resetInboxApprovalAttemptsForTests,
  beginInboxApprovalAttempt,
  updateInboxApprovalAttempt,
} from "./inbox-approval-attempts";
import { InboxItemCard } from "./InboxItemCard";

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

const COMMAND = "pnpm test -- --run";
const LIST_LINE = "Command: pnpm (open it to see the full command)";
const shell = (extra: Partial<ApprovalRequest> = {}, command = COMMAND): ApprovalRequest => ({
  approvalId: "a",
  kind: "shell.exec",
  riskLevel: "caution",
  status: "pending",
  payload: { command },
  preview: { toolName: "shell.exec", sessionId: "s", command },
  linkage: { workspaceId: "default", sessionId: "s", toolName: "shell.exec" },
  createdAt: "2026-12-21T00:00:00Z",
  explanationStatus: "not_requested",
  ...extra,
});
const SOURCE = "const pages = 2;\nreturn pages;";
const code = (): ApprovalRequest =>
  shell({
    kind: "code_mode.request",
    payload: { goal: "count the pages", source: SOURCE, reads: ["docs/plan.pdf"] },
    preview: { toolName: "code_mode.request" },
    linkage: { workspaceId: "default", sessionId: "s", toolName: "code_mode.request" },
  });
const itemFor = (record: ApprovalRequest, extra: Partial<OperatorInboxItem> = {}): OperatorInboxItem => ({
  id: "approval:a",
  kind: "approval",
  group: "needs_decision",
  title: "Review shell exec",
  summary: LIST_LINE,
  createdAt: record.createdAt,
  riskLevel: record.riskLevel,
  source: { workspaceId: "default", approvalId: "a", sessionId: "s", toolName: record.linkage?.toolName },
  href: "/inbox",
  ...extra,
});

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const onDecision = vi.fn();
const onDetails = vi.fn();

beforeEach(() => {
  for (const mock of [...Object.values(api), onDecision, onDetails]) mock.mockReset();
  api.fetchCodeModeReadiness.mockResolvedValue({ sandboxSupported: true, canRun: true });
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

const labels = () => [...container.querySelectorAll("button")].map((entry) => entry.textContent?.trim());
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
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
const actionText = () => container.querySelector('[aria-label="Requested action"]')?.textContent;

async function renderCard(item: OperatorInboxItem, loadReview = true) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InboxItemCard
          item={item}
          workspaceId="default"
          loadReview={loadReview}
          selected={false}
          contextOpen={false}
          onDetails={onDetails}
          onToggleContext={() => undefined}
          onDecision={onDecision}
        />
      </QueryClientProvider>,
    ),
  );
}
const resolves = (record: ApprovalRequest) =>
  api.resolveApproval.mockImplementation(async (_id: string, decision: string) => ({
    approval: { ...record, status: decision === "approve" ? "approved" : "rejected" },
    effects: [],
  }));

describe("deciding an Inbox request in its row", { timeout: 30_000 }, () => {
  it("shows the full command and approves a caution request in one click", async () => {
    const record = shell();
    api.fetchApproval.mockResolvedValue(record);
    resolves(record);
    await renderCard(itemFor(record));
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(actionText()).toBe(COMMAND);
    // The list's shortened line would only repeat, less exactly, what the block shows.
    expect(container.textContent).not.toContain(LIST_LINE);
    expect(labels()).toEqual(["Approve once", "Deny", "Details"]);
    expect(button("Details")!.hasAttribute("data-inbox-detail")).toBe(true);
    expect(container.querySelector("[data-inbox-owner]")?.textContent).toContain("Open in Chat");
    await click("Approve once");
    await until(() => expect(onDecision).toHaveBeenCalled());
    expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "approve");
    expect(onDecision).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Decision recorded: Approved"), true);
  });

  it("names the row, its request and its decisions after the row's heading", async () => {
    const record = shell();
    api.fetchApproval.mockResolvedValue(record);
    const item = itemFor(record);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          {["one", "two"].map((key) => (
            <InboxItemCard
              key={key}
              item={item}
              workspaceId="default"
              loadReview
              selected={false}
              contextOpen={false}
              onDetails={onDetails}
              onToggleContext={() => undefined}
              onDecision={onDecision}
            />
          ))}
        </QueryClientProvider>,
      ),
    );
    await until(() => expect(container.querySelectorAll('[aria-label="Approval decisions"]')).toHaveLength(2));
    const ids = [...container.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
    const nameOf = (element: Element) =>
      element
        .getAttribute("aria-labelledby")!
        .split(" ")
        .map((id) => {
          const part = document.getElementById(id)!;
          return part.getAttribute("aria-label") ?? part.textContent;
        })
        .join(" ");
    for (const card of container.querySelectorAll("article")) {
      const title = card.querySelector("h3")!.textContent;
      expect(card.getAttribute("aria-labelledby")).toBe(card.querySelector("h3")!.id);
      const names = ["Requested action", "Approval decisions"].map((label) =>
        nameOf(card.querySelector(`[aria-label="${label}"]`)!),
      );
      expect(names).toEqual([`Requested action ${title}`, `Approval decisions ${title}`]);
      expect(names.join()).not.toContain(COMMAND);
    }
  });

  it("keeps the running decision, its uncertain outcome and Check again when the request expires", async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const record = shell({ expiresAt });
    const item = itemFor(record, { expiresAt });
    api.fetchApproval.mockResolvedValue(record);
    let fail!: (cause: Error) => void;
    api.resolveApproval.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    await renderCard(item);
    await until(() => expect(button("Approve once")).toBeDefined());
    await click("Approve once");
    await until(() => expect(api.resolveApproval).toHaveBeenCalled());
    const later = Date.now() + 7_200_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await renderCard({ ...item });
      expect(container.textContent).toContain("Expired");
      expect(container.textContent).toContain("Recording the approval decision…");
      await act(async () => fail(new Error("network")));
      await until(() => expect(container.textContent).toContain("Decision outcome is uncertain."));
      // Checking again finds it still pending: nothing was sent, and an expired request offers no decision.
      await click("Check again");
      await until(() => expect(labels()).toEqual(["Details"]));
      expect(api.resolveApproval).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the line breaks of a fact that has several lines", async () => {
    const rollbackNote = "Stop the run.\nThen delete the report.";
    const record = shell({ rollbackNote });
    api.fetchApproval.mockResolvedValue(record);
    await renderCard(itemFor(record));
    await until(() => expect(button("Approve once")).toBeDefined());
    const blocks = [...container.querySelectorAll("pre")].map((block) => block.textContent);
    expect(blocks).toEqual([COMMAND, `Recovery: ${rollbackNote}`]);
  });

  it("puts the decision, Details and the conversation link on one wrapping line, with no divider", async () => {
    const record = shell();
    let load!: (value: ApprovalRequest) => void;
    api.fetchApproval.mockReturnValue(new Promise((resolve) => (load = resolve)));
    await renderCard(itemFor(record));
    // Details keeps its element, and so its keyboard focus, when the request arrives.
    const details = container.querySelector<HTMLElement>("[data-inbox-detail]")!;
    details.focus();
    await act(async () => load(record));
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(container.querySelector("[data-inbox-detail]")).toBe(details);
    expect(document.activeElement).toBe(details);

    const line = details.parentElement!;
    const group = container.querySelector('[aria-label="Approval decisions"]')!;
    expect(line.className).toContain("flex-wrap");
    expect(line.contains(group)).toBe(true);
    // Everything between the line and the group lays out as if it were not there.
    for (let box = group.parentElement!; box !== line; box = box.parentElement!) expect(box.className).toBe("contents");
    expect(container.querySelector('article [class*="border-t"]')).toBeNull();
    const controls = [...line.querySelectorAll("button, a")].map((control) => control.textContent);
    expect(controls).toEqual(["Approve once", "Deny", "Details", "Open in Chat"]);
  });

  it("gives an open danger review and a failed decision the full width", async () => {
    const record = shell({ riskLevel: "danger" });
    api.fetchApproval.mockResolvedValue(record);
    api.resolveApproval.mockRejectedValue(new Error("network"));
    await renderCard(itemFor(record));
    await until(() => expect(button("Review danger approval")).toBeDefined());
    await click("Review danger approval");
    const group = container.querySelector('[aria-label="Approval decisions"]')!;
    expect(group.className).toContain("has-[section:not([hidden])]:basis-full");
    expect(group.querySelector("section:not([hidden])")!.className).toContain("basis-full");
    await click("Approve once");
    await until(() => expect(button("Check again")).toBeDefined());
    const status = button("Check again")!.parentElement!;
    expect(status.className.split(" ")).toEqual(expect.arrayContaining(["order-last", "basis-full"]));
  });

  it("denies in one click", async () => {
    const record = shell();
    api.fetchApproval.mockResolvedValue(record);
    resolves(record);
    await renderCard(itemFor(record));
    await until(() => expect(button("Deny")).toBeDefined());
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "reject"));
  });

  it("opens a danger review in the row, then approves on the second click", async () => {
    const record = shell({ riskLevel: "danger" });
    api.fetchApproval.mockResolvedValue(record);
    resolves(record);
    await renderCard(itemFor(record));
    await until(() => expect(button("Review danger approval")).toBeDefined());
    expect(button("Approve once")).toBeUndefined();
    await click("Review danger approval");
    expect(api.resolveApproval).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click("Approve once");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "approve"));
  });

  it("refuses when the command changed since it was shown, and shows the new one", async () => {
    const record = shell();
    api.fetchApproval.mockResolvedValue(record);
    await renderCard(itemFor(record));
    await until(() => expect(button("Approve once")).toBeDefined());
    api.fetchApproval.mockResolvedValue(shell({}, "rm -rf build"));
    await click("Approve once");
    await until(() => expect(actionText()).toBe("rm -rf build"));
    expect(api.resolveApproval).not.toHaveBeenCalled();
    expect(onDecision).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("The approval changed."), false);
    // The page moves focus to this line, which says why nothing was sent.
    expect(container.querySelector("[data-inbox-decision-notice]")?.textContent).toContain("The approval changed.");
    expect(button("Approve once")).toBeDefined();
  });

  it("keeps Review request for nuclear, expired and unreadable approvals", async () => {
    api.fetchApproval.mockRejectedValue(new Error("offline"));
    await renderCard(itemFor(shell()));
    await until(() => expect(api.fetchApproval).toHaveBeenCalledTimes(1));
    await settle();
    expect(labels()).toEqual(["Review request"]);
    expect(container.textContent).toContain(LIST_LINE);

    api.fetchApproval.mockClear();
    await renderCard(itemFor(shell({ riskLevel: "nuclear" })));
    expect(labels()).toEqual(["Review request"]);
    // The record expired although the list row does not say so yet.
    const expired = shell({ approvalId: "old", expiresAt: "2026-01-01T00:00:00Z" });
    expect(api.fetchApproval).not.toHaveBeenCalled();
    api.fetchApproval.mockResolvedValue(expired);
    const item = itemFor(expired, { id: "approval:old" });
    await renderCard({ ...item, source: { ...item.source, approvalId: "old" } });
    await until(() => expect(api.fetchApproval).toHaveBeenCalledTimes(1));
    await settle();
    expect(labels()).toEqual(["Review request"]);
  });

  it("keeps Review request for a record that carries a change to read", async () => {
    const record = shell({ preview: { toolName: "shell.exec", command: COMMAND, patch: "-old\n+new" } });
    api.fetchApproval.mockResolvedValue(record);
    await renderCard(itemFor(record));
    await until(() => expect(api.fetchApproval).toHaveBeenCalled());
    await settle();
    expect(labels()).toEqual(["Review request"]);
    expect(container.textContent).not.toContain(COMMAND);
  });

  it("reads nothing for a later row until Show request, then moves focus to the request", async () => {
    const record = shell();
    api.fetchApproval.mockResolvedValue(record);
    await renderCard(itemFor(record), false);
    await settle();
    expect(api.fetchApproval).not.toHaveBeenCalled();
    expect(labels()).toEqual(["Show request", "Details"]);
    button("Show request")!.focus();
    await click("Show request");
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(actionText()).toBe(COMMAND);
    expect(button("Show request")).toBeUndefined();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Requested action");
  });

  it("reports a decision recorded before its own call returns, once", async () => {
    const record = shell();
    api.fetchApproval.mockResolvedValue(record);
    let finish!: (value: unknown) => void;
    api.resolveApproval.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await renderCard(itemFor(record));
    await until(() => expect(button("Approve once")).toBeDefined());
    await click("Approve once");
    await until(() => expect(api.resolveApproval).toHaveBeenCalled());
    // The live event re-reads the record while the approved work still runs.
    const approved = { ...record, status: "approved" as const };
    api.fetchApproval.mockResolvedValue(approved);
    await act(async () => client.invalidateQueries({ queryKey: ["approvals", "record"] }));
    await until(() => expect(onDecision).toHaveBeenCalledTimes(1));
    expect(onDecision).toHaveBeenCalledWith(expect.stringContaining("Decision recorded: Approved"), true);
    await act(async () => finish({ approval: approved, effects: [] }));
    await settle();
    expect(onDecision).toHaveBeenCalledTimes(1);
  });
});

it("leaves a decision made elsewhere to its own owner after only opening the danger review", async () => {
  const record = shell({ riskLevel: "danger" });
  api.fetchApproval.mockResolvedValue(record);
  await renderCard(itemFor(record));
  await until(() => expect(button("Review danger approval")).toBeDefined());
  await click("Review danger approval");
  // The detail panel decides the same request.
  await act(async () => {
    const token = beginInboxApprovalAttempt("default", "a")!;
    updateInboxApprovalAttempt("default", "a", token, "submitted", "Submitting…");
  });
  api.fetchApproval.mockResolvedValue({ ...record, status: "approved" });
  await act(async () => client.invalidateQueries({ queryKey: ["approvals", "record"] }));
  await until(() => expect(container.textContent).toContain("Decision recorded: Approved"));
  expect(button("Approve once")).toBeUndefined();
  expect(onDecision).not.toHaveBeenCalled();
});

describe("a Chat code request in its row", { timeout: 30_000 }, () => {
  const row = () => itemFor(code(), { summary: "Review the requested action." });

  it("names the goal and files, keeps the script one step away, and runs in one click", async () => {
    api.fetchApproval.mockResolvedValue(code());
    resolves(code());
    await renderCard(row());
    await until(() => expect(button("Run it")).toBeDefined());
    expect(container.querySelector("h3")?.textContent).toBe("Run code to count the pages");
    expect(container.textContent).toContain("Reads plan.pdf");
    const script = [...container.querySelectorAll("details")].find((d) => d.textContent?.includes("Show code"));
    expect(script?.open).toBe(false);
    expect(script?.querySelector("pre")?.textContent).toBe(SOURCE);
    // The script comes before the button that runs it.
    expect(script!.compareDocumentPosition(button("Run it")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await click("Run it");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "approve"));
  });

  it.each([
    ["Code Mode is off", () => api.fetchCodeModeReadiness.mockResolvedValue({ reason: "code_mode_off" })],
    [
      "This computer can't run Code Mode",
      () => api.fetchCodeModeReadiness.mockResolvedValue({ sandboxSupported: false }),
    ],
    ["Couldn't check Code Mode", () => api.fetchCodeModeReadiness.mockRejectedValue(new Error("offline"))],
  ])("offers no approve when it is not ready: %s", async (line, arrange) => {
    arrange();
    api.fetchApproval.mockResolvedValue(code());
    await renderCard(row());
    await until(() => expect(container.textContent).toContain(line));
    await until(() => expect(button("Deny")).toBeDefined());
    expect(labels().join()).not.toMatch(/Run it|Turn on|Approve once/);
    expect(container.querySelector("[data-inbox-owner]")?.textContent).toContain("Open in Chat");
  });

  it("does not join an older readiness read when Run it is pressed", async () => {
    api.fetchApproval.mockResolvedValue(code());
    resolves(code());
    await renderCard(row());
    await until(() => expect(button("Run it")).toBeDefined());
    // An earlier GET still reports ready. Only a fresh request sees the switch-off.
    api.fetchCodeModeReadiness.mockImplementation(async () =>
      freshReadsActive() ? { reason: "code_mode_off" } : { sandboxSupported: true, canRun: true },
    );
    await click("Run it");
    await until(() => expect(container.textContent).toContain("nothing was sent"));
    expect(api.resolveApproval).not.toHaveBeenCalled();
  });

  it("ignores the second click on Deny when Run it disappears", async () => {
    api.fetchApproval.mockResolvedValue(code());
    resolves(code());
    await renderCard(row());
    await until(() => expect(button("Run it")).toBeDefined());
    api.fetchCodeModeReadiness.mockResolvedValue({ reason: "code_mode_off" });
    await click("Run it");
    await until(() => expect(button("Run it")).toBeUndefined());
    await until(() => expect(button("Deny")?.disabled).toBe(false));
    await act(async () => {
      button("Deny")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });
    await settle();
    expect(api.resolveApproval).not.toHaveBeenCalled();
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "reject"));
  });

  it("sends nothing when Code Mode was switched off after the row was shown", async () => {
    api.fetchApproval.mockResolvedValue(code());
    resolves(code());
    await renderCard(row());
    await until(() => expect(button("Run it")).toBeDefined());
    api.fetchCodeModeReadiness.mockResolvedValue({ reason: "code_mode_off" });
    await click("Run it");
    await until(() => expect(container.textContent).toContain("nothing was sent"));
    expect(api.resolveApproval).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Code Mode is off");
    expect(button("Run it")).toBeUndefined();
    expect(button("Deny")).toBeDefined();

    // Switched back on elsewhere: checking again offers the run, and focus stays in the row.
    api.fetchCodeModeReadiness.mockResolvedValue({ sandboxSupported: true, canRun: true });
    button("Check again")!.focus();
    await click("Check again");
    await until(() => expect(button("Run it")).toBeDefined());
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Requested action");
    await click("Run it");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "approve"));
  });

  it("sends nothing when Code Mode could not be checked at the click, but still denies", async () => {
    api.fetchApproval.mockResolvedValue(code());
    resolves(code());
    await renderCard(row());
    await until(() => expect(button("Run it")).toBeDefined());
    api.fetchCodeModeReadiness.mockRejectedValue(new Error("offline"));
    await click("Run it");
    await until(() => expect(button("Try again")).toBeDefined());
    expect(api.resolveApproval).not.toHaveBeenCalled();
    await click("Deny");
    await until(() => expect(api.resolveApproval).toHaveBeenCalledExactlyOnceWith("a", "reject"));
  });

  it("marks readiness stale after a decision", async () => {
    api.fetchApproval.mockResolvedValue(code());
    resolves(code());
    await renderCard(row());
    await until(() => expect(button("Deny")).toBeDefined());
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await click("Deny");
    await until(() => expect(onDecision).toHaveBeenCalled());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["code-mode", "readiness"] });
  });

  it("marks readiness stale when the run is recorded before its call returns", async () => {
    api.fetchApproval.mockResolvedValue(code());
    api.resolveApproval.mockReturnValue(new Promise(() => undefined));
    await renderCard(row());
    await until(() => expect(button("Run it")).toBeDefined());
    await click("Run it");
    await until(() => expect(api.resolveApproval).toHaveBeenCalled());
    api.fetchApproval.mockResolvedValue({ ...code(), status: "approved" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => client.invalidateQueries({ queryKey: ["approvals", "record"] }));
    await until(() => expect(onDecision).toHaveBeenCalled());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["code-mode", "readiness"] });
  });

  it("does not read Code Mode readiness for other requests", async () => {
    api.fetchApproval.mockResolvedValue(shell());
    await renderCard(itemFor(shell()));
    await until(() => expect(button("Approve once")).toBeDefined());
    expect(api.fetchCodeModeReadiness).not.toHaveBeenCalled();
  });

  it("leaves a specialist code run to its review without reading its evidence", async () => {
    const run = shell({ kind: "code_mode.run", linkage: { workspaceId: "default", sessionId: "s" } });
    api.fetchApproval.mockResolvedValue(run);
    // The list names a tool a row may decide; only the record says what it is.
    const listed = itemFor(run);
    await renderCard({ ...listed, source: { ...listed.source, toolName: "shell.exec" } });
    await until(() => expect(api.fetchApproval).toHaveBeenCalled());
    await settle();
    expect(labels()).toEqual(["Review request"]);
    expect(api.fetchApprovalReplay).not.toHaveBeenCalled();
  });
});
