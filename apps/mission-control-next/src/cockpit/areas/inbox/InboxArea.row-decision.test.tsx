// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest, OperatorInboxItem, OperatorInboxResponse } from "@goatcitadel/contracts";
import { UiPreferencesProvider } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { InspectorPanel, InspectorProvider } from "../../app/inspector";
import { __resetInboxApprovalAttemptsForTests } from "./inbox-approval-attempts";
import { InboxArea } from "./InboxArea";

const api = vi.hoisted(() => ({
  fetchApproval: vi.fn(),
  fetchApprovals: vi.fn(),
  resolveApproval: vi.fn(),
  fetchCodeModeReadiness: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: api.fetchApproval,
  fetchApprovals: api.fetchApprovals,
}));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [] })),
}));
const inbox = vi.hoisted(() => ({ result: null as unknown }));
vi.mock("../../data/use-operator-inbox", () => ({
  useOperatorInbox: () => inbox.result,
  useCachedInboxItem: () => ({ projection: (inbox.result as { data?: unknown })?.data, fingerprint: "cached" }),
}));

const commandOf = (id: string) => `pnpm run ${id} --secret-looking-tail`;
const record = (id: string): ApprovalRequest => ({
  approvalId: id,
  kind: "shell.exec",
  riskLevel: "caution",
  status: "pending",
  payload: { command: commandOf(id) },
  preview: { toolName: "shell.exec", command: commandOf(id) },
  linkage: { workspaceId: "default", toolName: "shell.exec" },
  createdAt: "2026-12-21T00:00:00Z",
  explanationStatus: "not_requested",
});
const rows = Array.from({ length: 12 }, (_, index): OperatorInboxItem => {
  const id = `r${String(index).padStart(2, "0")}`;
  return {
    id: `approval:${id}`,
    kind: "approval",
    group: "needs_decision",
    title: "Review shell exec",
    summary: "Command: pnpm (open it to see the full command)",
    createdAt: `2026-12-21T00:00:${String(index).padStart(2, "0")}Z`,
    riskLevel: "caution",
    source: { workspaceId: "default", approvalId: id, toolName: "shell.exec" },
    href: "/inbox",
  };
});

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

function show(items: OperatorInboxItem[]) {
  const none = { known: 0, complete: true };
  const data: OperatorInboxResponse = {
    authority: "derived_projection",
    workspaceId: "default",
    generatedAt: "2026-12-21T00:01:00Z",
    items,
    coverage: [{ source: "approvals", state: "current" }],
    counts: {
      needs_decision: { known: items.length, complete: true },
      proposals: none,
      needs_attention: none,
      updates: none,
    },
  };
  inbox.result = { data, isLoading: false, isError: false, isFetching: false, refetch: vi.fn() };
}
const render = () =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <UiPreferencesProvider>
          <CockpitNavigationProvider>
            <InspectorProvider>
              <InboxArea />
              <InspectorPanel />
            </InspectorProvider>
          </CockpitNavigationProvider>
        </UiPreferencesProvider>
      </QueryClientProvider>,
    ),
  );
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
const row = (id: string) => container.querySelector<HTMLElement>(`[data-inbox-row="approval:${id}"]`)!;
const rowButton = (id: string, label: string) =>
  [...row(id).querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
const focusedRow = () => document.activeElement?.closest("[data-inbox-row]")?.getAttribute("data-inbox-row");
const announced = () => container.querySelector("[data-inbox-announcer]")?.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  localStorage.clear();
  window.history.replaceState(null, "", "/inbox");
  api.fetchApprovals.mockReset().mockResolvedValue({ items: [] });
  api.fetchApproval.mockReset().mockImplementation(async (id: string) => record(id));
  api.resolveApproval.mockReset().mockImplementation(async (id: string, decision: string) => ({
    approval: { ...record(id), status: decision === "approve" ? "approved" : "rejected" },
    effects: [],
  }));
  show(rows);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  __resetInboxApprovalAttemptsForTests();
  vi.unstubAllGlobals();
});

it("reads at most 5 approval records for 12 waiting rows", async () => {
  await render();
  await until(() => expect(rowButton("r04", "Approve once")).toBeDefined());
  await settle();
  const read = () => new Set(api.fetchApproval.mock.calls.map(([id]) => id as string));
  expect([...read()].sort()).toEqual(["r00", "r01", "r02", "r03", "r04"]);
  expect(rowButton("r05", "Show request")).toBeDefined();
  await act(async () => rowButton("r09", "Show request")!.click());
  await until(() => expect(rowButton("r09", "Approve once")).toBeDefined());
  expect(read().size).toBe(6);
});

it("does not spend a read on a row that can never be decided in place", async () => {
  const nuclear: OperatorInboxItem = { ...rows[0]!, riskLevel: "nuclear" };
  show([nuclear, ...rows.slice(1)]);
  await render();
  await until(() => expect(rowButton("r05", "Approve once")).toBeDefined());
  expect(api.fetchApproval.mock.calls.map(([id]) => id)).not.toContain("r00");
  expect(rowButton("r00", "Review request")).toBeDefined();
});

it("never puts the command in the list item's own summary", async () => {
  const before = structuredClone(rows);
  await render();
  await until(() => expect(rowButton("r00", "Approve once")).toBeDefined());
  expect(row("r00").textContent).toContain(commandOf("r00"));
  expect(rows).toEqual(before);
  expect(row("r00").querySelector("h3")?.textContent).not.toContain(commandOf("r00"));
  expect(container.querySelector(`[title*="--secret-looking-tail"]`)).toBeNull();
  await act(async () => rowButton("r00", "Approve once")!.click());
  await until(() => expect(announced()).toContain("Approved"));
  expect(announced()).not.toContain("pnpm");
});

it("moves focus to the next row after an in-row decision", async () => {
  await render();
  await until(() => expect(rowButton("r01", "Deny")).toBeDefined());
  rowButton("r01", "Deny")!.focus();
  await act(async () => rowButton("r01", "Deny")!.click());
  await until(() => expect(focusedRow()).toBe("approval:r02"));
  expect(document.activeElement?.hasAttribute("data-inbox-detail")).toBe(true);
  show(rows.filter((item) => item.id !== "approval:r01"));
  await render();
  expect(focusedRow()).toBe("approval:r02");
  // The letter shortcuts continue from there.
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })));
  expect(focusedRow()).toBe("approval:r03");
});

it("keeps keyboard focus in the list when a deciding row leaves before its call returns", async () => {
  api.resolveApproval.mockReturnValue(new Promise(() => undefined));
  await render();
  await until(() => expect(rowButton("r00", "Approve once")).toBeDefined());
  rowButton("r00", "Approve once")!.focus();
  await act(async () => rowButton("r00", "Approve once")!.click());
  await until(() => expect(api.resolveApproval).toHaveBeenCalled());
  show(rows.slice(1));
  await render();
  await until(() => expect(focusedRow()).toBe("approval:r01"));
});

it("puts focus on the reason when a changed request was not sent", async () => {
  await render();
  await until(() => expect(rowButton("r00", "Approve once")).toBeDefined());
  api.fetchApproval.mockImplementation(async (id: string) => ({
    ...record(id),
    payload: { command: "rm -rf build" },
    preview: { toolName: "shell.exec", command: "rm -rf build" },
  }));
  await act(async () => rowButton("r00", "Approve once")!.click());
  await until(() => expect(document.activeElement?.textContent).toContain("The approval changed."));
  expect(focusedRow()).toBe("approval:r00");
  await until(() => expect(row("r00").textContent).toContain("rm -rf build"));
  expect(api.resolveApproval).not.toHaveBeenCalled();
  expect(announced()).not.toContain("rm -rf");
});

it("lands arrow, Home and End on each row's Details button, never inside a closed disclosure", async () => {
  const code = (id: string): ApprovalRequest => ({
    ...record(id),
    kind: "code_mode.request",
    payload: { goal: "count", source: "return 1;" },
    preview: { toolName: "code_mode.request" },
    linkage: { workspaceId: "default", toolName: "code_mode.request" },
  });
  api.fetchCodeModeReadiness.mockResolvedValue({ reason: "code_mode_off" });
  api.fetchApproval.mockImplementation(async (id: string) => (id === "r01" ? code(id) : record(id)));
  show(
    rows.map((item, index) =>
      index === 1 ? { ...item, source: { ...item.source, toolName: "code_mode.request" } } : item,
    ),
  );
  await render();
  await until(() => expect(row("r01").querySelector("details")).not.toBeNull());
  rowButton("r00", "Deny")!.focus();
  for (const [key, id] of [
    ["ArrowDown", "r01"],
    ["End", "r11"],
    ["Home", "r00"],
  ] as const) {
    await act(
      async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })),
    );
    expect(focusedRow()).toBe(`approval:${id}`);
    expect(document.activeElement?.hasAttribute("data-inbox-detail")).toBe(true);
  }
});

const later = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7_200_000);
const expiring = (item: OperatorInboxItem) => ({ ...item, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });

it("keeps a deciding row in place when it expires, so its result is still reported", async () => {
  const [first, ...rest] = rows;
  show([expiring(first!), ...rest]);
  let finish!: (value: unknown) => void;
  api.resolveApproval.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await render();
  await until(() => expect(rowButton("r00", "Approve once")).toBeDefined());
  await act(async () => rowButton("r00", "Approve once")!.click());
  await until(() => expect(api.resolveApproval).toHaveBeenCalled());
  const element = row("r00");
  const clock = later();
  try {
    await render();
    expect(row("r00")).toBe(element);
    // The heading still counts the row it shows.
    expect(container.querySelector('[data-inbox-count="needs_decision"]')?.textContent).toBe("12");
    expect(row("r00").textContent).toContain("Recording the approval decision…");
    await act(async () => finish({ approval: { ...record("r00"), status: "approved" }, effects: [] }));
    await until(() => expect(announced()).toContain("Approved"));
  } finally {
    clock.mockRestore();
  }
});

it("moves focus with a row that expires while it holds focus", async () => {
  const [first, ...rest] = rows;
  show([expiring(first!), ...rest]);
  await render();
  await until(() => expect(rowButton("r00", "Approve once")).toBeDefined());
  rowButton("r00", "Approve once")!.focus();
  const clock = later();
  try {
    await render();
    await until(() => expect(focusedRow()).toBe("approval:r00"));
    expect(row("r00").closest("section")?.textContent).toContain("Expired");
    expect(document.activeElement?.textContent).toBe("Details");
    expect(rowButton("r00", "Approve once")).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it("drops an expiring decision from its group at its deadline, not at the next minute", async () => {
  const [first, ...rest] = rows;
  show([{ ...first!, expiresAt: new Date(Date.now() + 700).toISOString() }, ...rest]);
  const count = () => container.querySelector('[data-inbox-count="needs_decision"]')?.textContent;
  await render();
  await until(() => expect(count()).toBe("11"));
  expect(container.querySelector('[data-inbox-count="expired"]')?.textContent).toBe("1");
});
