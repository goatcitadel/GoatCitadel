import { act, create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { WorkWaitingDecisions } from "./WorkWaitingDecisions";
const state = vi.hoisted(() => ({
  data: undefined as unknown,
  isError: false,
  isLoading: false,
  isFetching: false,
  error: null as unknown,
}));
vi.mock("../../data/use-operator-inbox", () => ({ useOperatorInbox: () => state }));
vi.mock("../../ui/NativeOwnerLink", () => ({
  NativeOwnerLink: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

afterEach(() => {
  Object.assign(state, { data: undefined, isError: false, isLoading: false, isFetching: false, error: null });
});

const decision = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: "approval",
  group: "needs_decision",
  title: `Title ${id}`,
  summary: `Summary ${id}`,
  source: { workspaceId: "default", runId: `run-${id}` },
  href: `/inbox?approvalId=${id}`,
  ...extra,
});
const snapshot = (known: number, complete = true, items: unknown[] = []) => ({
  workspaceId: "default",
  generatedAt: "2026-10-22T12:00:00.000Z",
  counts: { needs_decision: { known, complete } },
  items,
});
async function render() {
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(<WorkWaitingDecisions workspaceId="default" />);
  });
  return {
    text: () => JSON.stringify(renderer.toJSON()),
    links: () => renderer.root.findAllByType("a").map((node) => node.props.href),
    tree: () => renderer.toJSON(),
    unmount: () => act(() => renderer.unmount()),
  };
}

it("shows one line in Work: '3 decisions waiting' with an Open Inbox link", async () => {
  // Every decision counts, whether or not a run is linked, and the Gateway count wins over the listed rows.
  state.data = snapshot(3, true, [decision("a"), decision("b", { source: { workspaceId: "default" } })]);
  const view = await render();
  expect(view.text()).toContain("3 decisions waiting");
  expect(view.text()).not.toContain("At least");
  expect(view.text()).toContain("Open Inbox");
  expect(view.links()).toEqual(["/inbox"]);
  for (const copy of ["Title a", "Summary a", "Title b", "Waiting on your decision", "From your Inbox"])
    expect(view.text()).not.toContain(copy);
  view.unmount();
});

it("counts one decision in the singular", async () => {
  state.data = snapshot(1, true, [decision("a")]);
  const view = await render();
  expect(view.text()).toContain("1 decision waiting");
  view.unmount();
});

it("still says when decisions couldn't be checked", async () => {
  state.data = snapshot(3, false, [decision("a")]);
  const view = await render();
  expect(view.text()).toContain("At least 3 decisions waiting");
  expect(view.text()).toContain("couldn't be checked, so a decision may still be waiting.");
  expect(view.links()).toEqual(["/inbox"]);
  view.unmount();
});

it("shows only the couldn't-be-checked line with the Inbox link when nothing is known", async () => {
  state.data = snapshot(0, false);
  const view = await render();
  expect(view.text()).toContain("couldn't be checked");
  expect(view.text()).not.toContain("decisions waiting");
  expect(view.links()).toEqual(["/inbox"]);
  view.unmount();
});

it("renders nothing when nothing is waiting and everything was checked", async () => {
  state.data = snapshot(0);
  const view = await render();
  expect(view.tree()).toBeNull();
  view.unmount();
});

it("keeps the first-load line", async () => {
  state.isLoading = true;
  const view = await render();
  expect(view.text()).toContain("Checking current decisions…");
  view.unmount();
});

it("adds no line during a background refresh", async () => {
  state.data = snapshot(2);
  const quiet = await render();
  const before = quiet.text();
  quiet.unmount();
  state.isFetching = true;
  const view = await render();
  expect(view.text()).toBe(before);
  view.unmount();
});

it("never counts data for another workspace", async () => {
  for (const data of [
    { ...snapshot(4), workspaceId: "other" },
    snapshot(4, true, [decision("a", { source: { workspaceId: "other" } })]),
  ]) {
    state.data = data;
    const view = await render();
    expect(view.text()).not.toContain("decisions waiting");
    expect(view.text()).toContain("couldn't be checked");
    view.unmount();
  }
});

it("shows decision source failures without treating them as no decisions", async () => {
  state.data = snapshot(2);
  state.isError = true;
  state.error = new Error("Inbox unavailable");
  const view = await render();
  expect(view.text()).toContain("Decisions unavailable");
  expect(view.text()).not.toContain("decisions waiting");
  view.unmount();
});

it("leaves decisions that expired since the Inbox read out of the count, as Inbox does", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-10-22T12:05:00.000Z"));
    state.data = snapshot(2, true, [
      decision("old", { expiresAt: "2026-10-22T12:01:00.000Z" }),
      decision("live", { expiresAt: "2099-01-01T00:00:00Z" }),
    ]);
    const view = await render();
    expect(view.text()).toContain("1 decision waiting");
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("drops a decision from the count when it expires, without waiting for the next Inbox read", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-10-22T12:00:00.000Z"));
    state.data = snapshot(1, true, [decision("soon", { expiresAt: "2026-10-22T12:00:10.000Z" })]);
    const view = await render();
    expect(view.text()).toContain("1 decision waiting");
    await act(async () => {
      vi.advanceTimersByTime(11_000);
    });
    expect(view.tree()).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});
