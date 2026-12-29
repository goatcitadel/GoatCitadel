// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { WorkRunDetail } from "./WorkRunDetail";
import { formatMoney } from "@goatcitadel/mission-control-shared/content/format";

const api = vi.hoisted(() => ({ fetch: vi.fn() }));
const route = vi.hoisted(() => ({ search: "", hash: "" }));
vi.mock("@goatcitadel/mission-control-shared/api/durable", () => ({ fetchObserveRunTrace: api.fetch }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace-a" }),
}));
vi.mock("../../app/use-cockpit-route", () => ({
  useCockpitRoute: () => ({ navigate: vi.fn(), pathname: "/work/runs/run-a", search: route.search, hash: route.hash }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [{ workspaceId: "workspace-other", name: "Build box" }] })),
}));
vi.mock("../../app/ScopeSwitcher", () => ({ ScopeSwitcher: () => null }));
vi.mock("./RunEvidenceSections", () => ({ RunEvidenceSections: () => null }));
vi.mock("./RunLineage", () => ({ RunLineage: () => <p>Lineage evidence</p> }));
vi.mock("./RunSignedReceipt", () => ({
  RunSignedReceipt: ({ runId }: { runId: string }) => <p>Receipt for {runId}</p>,
}));
vi.mock("./RunArtifacts", () => ({ RunArtifacts: () => null }));
vi.mock("./RunWorkspaceContext", () => ({ RunWorkspaceContext: () => null }));
vi.mock("./WorkRunControls", () => ({ WorkRunControls: () => null }));

const container = document.createElement("div");
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let root: ReturnType<typeof createRoot>;
it("keeps the exact native approval owner visible when canonical trace coverage is incomplete", async () => {
  route.search =
    "?keep=yes&citadelId=c&workspaceId=stale&runId=other&sessionId=other&approvalId=stale&shell=classic&shellScope=visit";
  route.hash = "#receipt";
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "waiting",
      payload: { workspaceId: "workspace-a", sessionId: "session-a" },
    },
    durable: { checkpoints: { state: "unknown", items: [] }, timeline: { state: "unknown", items: [] } },
    toolCalls: { state: "unknown", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: {
      state: "unknown",
      missingIds: ["missing"],
      items: [{ approvalId: "actual-owner", kind: "tool.invoke", status: "pending", riskLevel: "caution" }],
    },
    errors: { state: "not_available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("this list may be incomplete"));
  const history = [...container.querySelectorAll("a")].find(
    (link) => link.textContent?.trim() === "Open approval history",
  )!;
  const decision = [...container.querySelectorAll("a")].find(
    (link) => link.textContent?.trim() === "Review linked decision",
  )!;
  expect(history).toBeDefined();
  expect(decision).toBeDefined();
  for (const link of [history, decision]) {
    const target = new URL(link.href);
    expect(target.pathname).toBe("/inbox");
    expect(target.searchParams.get("workspaceId")).toBe("workspace-a");
    expect(target.searchParams.get("runId")).toBe("run-a");
    expect(target.searchParams.get("sessionId")).toBe("session-a");
    expect(target.searchParams.get("view")).toBe("history");
    expect(target.searchParams.get("shell")).toBe("cockpit");
    expect(target.searchParams.get("keep")).toBe("yes");
    expect(target.searchParams.get("citadelId")).toBe("c");
    expect(target.searchParams.has("shellScope")).toBe(false);
    expect(target.hash).toBe("#receipt");
  }
  expect(new URL(decision.href).searchParams.get("approvalId")).toBe("actual-owner");
  expect(new URL(history.href).searchParams.has("approvalId")).toBe(false);
  const incomplete = [...container.querySelectorAll("a")].find((link) => link.textContent?.trim() === "Open in Inbox")!;
  expect(incomplete.href).toBe(history.href);
  expect(container.textContent).not.toContain("Open approvals in the classic view");
  const conversation = [...container.querySelectorAll("a")].find(
    (link) => link.textContent?.trim() === "Open this conversation in Chat",
  )!;
  const health = [...container.querySelectorAll("a")].find(
    (link) => link.textContent?.trim() === "Open runtime health in System",
  )!;
  for (const [link, pathname] of [
    [conversation, "/chat"],
    [health, "/system"],
  ] as const) {
    expect(link).toBeDefined();
    const target = new URL(link.href);
    expect(target.pathname).toBe(pathname);
    expect(target.searchParams.get("workspaceId")).toBe("workspace-a");
    expect(target.searchParams.get("runId")).toBe("run-a");
    expect(target.searchParams.get("sessionId")).toBe("session-a");
    expect(target.searchParams.has("approvalId")).toBe(false);
    expect(target.searchParams.get("keep")).toBe("yes");
    expect(target.searchParams.get("citadelId")).toBe("c");
    expect(target.searchParams.get("shell")).toBe("cockpit");
    expect(target.searchParams.has("shellScope")).toBe(false);
    expect(target.hash).toBe("#receipt");
  }
  expect(container.textContent).not.toContain("Open the classic runtime view");
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  route.search = "";
  route.hash = "";
});
it("keeps the signed evidence receipt reachable while technical details are hidden", async () => {
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "completed",
      payload: { workspaceId: "workspace-a" },
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: { state: "available", items: [] },
    errors: { state: "available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Receipt for run-a"));
  expect(container.textContent).not.toContain("Lineage evidence");
});
it.each([
  { name: "selected", workspaceId: "workspace-a", metadata: {}, heading: "Recorded run errors" },
  { name: "other", workspaceId: "workspace-other", metadata: {}, heading: "Run in another workspace" },
  { name: "missing", workspaceId: undefined, metadata: {}, heading: "Run workspace unknown" },
  {
    name: "conflicting",
    workspaceId: "workspace-a",
    metadata: { workspaceId: "workspace-other" },
    heading: "Run workspace unknown",
  },
])("renders the recorded workspace state and gates errors ($name)", async ({ workspaceId, metadata, heading }) => {
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "failed",
      updatedAt: "2026-10-05T00:00:00Z",
      payload: { workspaceId },
      metadata,
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: { state: "available", items: [] },
    errors: {
      state: "available",
      items: [{ source: "tool", id: "error-a", message: "Owner-reported tool failure" }],
    },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain(heading));
  expect(container.textContent?.includes("Owner-reported tool failure")).toBe(heading === "Recorded run errors");
  expect(container.querySelector('[aria-label="Recorded run errors"] a')).toBeNull();
});
it("23.2: leads with the approval wait and the recorded errors before the run history", async () => {
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "waiting",
      updatedAt: "2026-10-05T00:00:00Z",
      payload: { workspaceId: "workspace-a" },
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: {
      state: "available",
      items: [{ approvalId: "ap-1", kind: "tool.invoke", status: "pending", riskLevel: "caution" }],
    },
    errors: { state: "available", items: [{ source: "tool", id: "error-a", message: "Owner-reported tool failure" }] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("This run is waiting for your approval."));
  const inbox = [...container.querySelectorAll("a")].find((link) => link.textContent?.trim() === "Open in Inbox")!;
  expect(new URL(inbox.href).pathname).toBe("/inbox");
  expect(new URL(inbox.href).searchParams.get("approvalId")).toBe("ap-1");
  const errors = container.querySelector('[aria-label="Recorded run errors"]')!;
  const history = [...container.querySelectorAll("h2")].find((item) => item.textContent === "Run history")!;
  expect(errors.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
it("shows a recorded zero provider cost instead of Unknown", async () => {
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "completed",
      payload: { workspaceId: "workspace-a" },
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "available", items: [{ turnId: "turn-a" }], totals: { costUsd: 0 } },
    approvals: { state: "available", items: [] },
    errors: { state: "available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Recorded cost"));
  expect(container.textContent).toContain(formatMoney(0, { atLeast: true }));
});
it("WK-10: says how much of the run history is shown and offers the rest", async () => {
  document.body.appendChild(container);
  root = createRoot(container);
  const events = Array.from({ length: 15 }, (_, index) => ({
    eventId: `event-${index}`,
    eventType: "run.started",
    createdAt: `2026-10-16T10:${String(index).padStart(2, "0")}:00.000Z`,
  }));
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-history",
      workflowKey: "chat.turn.execute",
      status: "completed",
      payload: { workspaceId: "workspace-a" },
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: events } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: { state: "available", items: [] },
    errors: { state: "available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-history" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Showing the latest 12 of 15 events."));
  const history = [...container.querySelectorAll("h2")].find(
    (item) => item.textContent === "Run history",
  )!.parentElement!;
  expect(history.querySelectorAll("li")).toHaveLength(12);
  const toggle = [...history.querySelectorAll("button")].find((item) => item.textContent === "Show all 15")!;
  toggle.focus();
  await act(async () => toggle.click());
  expect(history.querySelectorAll("li")).toHaveLength(15);
  expect(container.textContent).toContain("Showing all 15 events.");
  expect(document.activeElement?.textContent).toBe("Show fewer");
});

it("names the workspace of a run in another workspace and offers to switch to it", async () => {
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "failed",
      payload: { workspaceId: "workspace-other" },
      metadata: {},
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: { state: "available", items: [] },
    errors: { state: "available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("This run is in the Build box workspace."));
  expect(container.textContent).toContain("Run in another workspace");
  expect([...container.querySelectorAll("button")].some((entry) => entry.textContent === "Switch to Build box")).toBe(
    true,
  );
});
it("says a run with no recorded workspace can't be shown or recovered, and that its record is kept", async () => {
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: { runId: "run-a", workflowKey: "chat.turn.execute", status: "failed", payload: {}, metadata: {} },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: { state: "available", items: [] },
    errors: { state: "available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Run workspace unknown"));
  expect(container.textContent).toContain(
    "GoatCitadel has no workspace recorded for this run, so Work can't show or recover it. Its record is kept.",
  );
});

it("says the workspace list couldn't be read for a run in another workspace, and offers no switch", async () => {
  const { fetchWorkspaces } = await import("@goatcitadel/mission-control-shared/api/workspaces");
  vi.mocked(fetchWorkspaces).mockRejectedValueOnce(new Error("Gateway unreachable"));
  document.body.appendChild(container);
  root = createRoot(container);
  api.fetch.mockResolvedValue({
    run: {
      runId: "run-a",
      workflowKey: "chat.turn.execute",
      status: "failed",
      payload: { workspaceId: "workspace-other" },
      metadata: {},
    },
    durable: { checkpoints: { state: "available", items: [] }, timeline: { state: "available", items: [] } },
    toolCalls: { state: "available", items: [] },
    providerUsage: { state: "unknown", items: [] },
    approvals: { state: "available", items: [] },
    errors: { state: "available", items: [] },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <WorkRunDetail runId="run-a" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Couldn't read your workspace list, so this can't be checked right now."),
  );
  expect(container.textContent).not.toContain("isn't in your list");
});
