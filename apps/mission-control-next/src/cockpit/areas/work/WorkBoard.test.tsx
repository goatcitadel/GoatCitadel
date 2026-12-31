// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchDurableRunHistory } from "@goatcitadel/mission-control-shared/api/durable";
import { fetchTasks } from "@goatcitadel/mission-control-shared/api/tasks";
import {
  publishEventStreamStatus,
  resetEventStreamStatus,
} from "@goatcitadel/mission-control-shared/state/event-stream-status-store";
import { WorkBoard } from "./WorkBoard";

vi.mock("./WorkWaitingDecisions", () => ({ WorkWaitingDecisions: () => null }));
// The bulk owner is covered by its own tests; here it only reports which tasks it would act on.
vi.mock("./WorkTaskBulkActions", () => ({
  WorkTaskBulkActions: ({ selected }: { selected: { taskId: string }[] }) => (
    <p data-testid="bulk-targets">{selected.map((task) => task.taskId).join(",") || "none"}</p>
  ),
}));
// The create owner is covered by its own tests (it focuses its Title field); here it only offers Close.
vi.mock("./WorkTaskCreate", () => ({
  WorkTaskCreate: ({ onClose }: { onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      Close new task
    </button>
  ),
}));
vi.mock("@goatcitadel/mission-control-shared/api/durable", () => ({ fetchDurableRunHistory: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/tasks", () => ({ fetchTasks: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace-a" }),
}));
const route = vi.hoisted(() => ({ search: "" }));
vi.mock("../../app/use-cockpit-route", () => ({
  useCockpitRoute: () => ({ rest: [], search: route.search, navigate: vi.fn() }),
}));

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const viewport = (stacked: boolean) =>
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: stacked && media.includes("width <"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));

const task = (taskId: string, title: string) => ({
  taskId,
  revision: 1,
  workspaceId: "workspace-a",
  title,
  status: "planning",
  priority: "normal",
  createdAt: "2026-10-06",
  updatedAt: "2026-10-06",
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  viewport(false);
  route.search = "";
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(fetchDurableRunHistory).mockResolvedValue({ items: [] } as never);
  vi.mocked(fetchTasks).mockResolvedValue({
    items: [task("a", "Outline release"), task("b", "Draft notes"), task("c", "Draft summary")],
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  resetEventStreamStatus();
});

const targets = () => container.querySelector('[data-testid="bulk-targets"]')?.textContent;
async function setValue(label: string, value: string) {
  const id = [...container.querySelectorAll("label")].find((item) => item.textContent === label)!.htmlFor;
  const field = document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
  await act(async () => {
    if (field instanceof HTMLSelectElement) {
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
}
async function check(title: string) {
  const box = [...container.querySelectorAll("label")]
    .find((item) => item.textContent?.includes(title))!
    .querySelector("input")!;
  await act(async () => box.click());
}

describe("Work board selection", () => {
  it("applies a bulk action only to selected tasks that are visible and names the hidden ones", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
    const select = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Select tasks",
    )!;
    await act(async () => select.click());
    await check("Outline release");
    await check("Draft notes");
    await check("Draft summary");
    expect(targets()).toBe("a,b,c");

    await setValue("Search loaded work", "notes");
    expect(targets()).toBe("b");
    expect(container.textContent).toContain("2 selected tasks are outside the current view and won't change.");

    await setValue("Search loaded work", "draft");
    expect(targets()).toBe("b,c");
    expect(container.textContent).toContain("1 selected task is outside the current view and won't change.");

    await setValue("Search loaded work", "");
    await setValue("Record type", "run");
    expect(targets()).toBe("none");
    expect(container.textContent).toContain("3 selected tasks are outside the current view and won't change.");

    await setValue("Record type", "all");
    expect(targets()).toBe("a,b,c");
    expect(container.textContent).not.toContain("outside the current view");
  });
});

describe("Work board on narrow widths", () => {
  it("opens the linked column and keeps explicit choices across refreshes", async () => {
    viewport(true);
    route.search = "?column=done";
    vi.mocked(fetchTasks).mockResolvedValue({
      items: [{ ...task("done", "Plan a team offsite"), status: "done" }],
    } as never);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(container.querySelector('section[aria-label="Done"]')?.textContent).toContain("Plan a team offsite"),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Board column"] button')!.click());
    await act(async () => client.invalidateQueries());
    expect(container.querySelector('section[aria-label="Active"]')).not.toBeNull();
  });

  it("reveals matching work on search, respects manual picks and restores the unfiltered column", async () => {
    viewport(true);
    route.search = "?column=invalid";
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.querySelector('section[aria-label="Needs attention"]')).not.toBeNull());
    const field = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    field.focus();
    await setValue("Search loaded work", "Outline");
    expect(container.querySelector('section[aria-label="Active"]')?.textContent).toContain("Outline release");
    expect(document.activeElement).toBe(field);
    const picker = container.querySelector('[aria-label="Board column"]')!;
    await act(async () => picker.querySelectorAll("button")[1]!.click());
    expect(container.querySelector('section[aria-label="Needs attention"]')).not.toBeNull();
    await setValue("Search loaded work", "Draft");
    expect(container.textContent).toContain("Draft notes");
    await setValue("Search loaded work", "");
    expect(container.querySelector('section[aria-label="Needs attention"]')).not.toBeNull();
  });

  it("shows one column at a time with a named, counted column picker", async () => {
    viewport(true);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    const picker = () => container.querySelector('[role="group"][aria-label="Board column"]')!;
    await vi.waitFor(() => expect(picker()).not.toBeNull());
    const choice = (title: string) =>
      [...picker().querySelectorAll("button")].find((button) => button.textContent?.startsWith(title))!;
    expect(choice("Needs attention").getAttribute("aria-pressed")).toBe("true");
    expect(choice("Active").textContent).toBe("Active 3");
    expect(container.querySelectorAll("section[aria-label]").length).toBe(1);
    expect(container.querySelector('section[aria-label="Needs attention"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Outline release");

    await act(async () => choice("Active").click());
    expect(choice("Active").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('section[aria-label="Active"]')).not.toBeNull();
    expect(container.querySelector('section[aria-label="Needs attention"]')).toBeNull();
    expect(container.textContent).toContain("Outline release");

    const select = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Select tasks",
    )!;
    await act(async () => select.click());
    await check("Outline release");
    expect(targets()).toBe("a");
    await act(async () => choice("Needs attention").click());
    expect(targets()).toBe("none");
    expect(container.textContent).toContain("1 selected task is outside the current view and won't change.");
    await act(async () => choice("Active").click());
    expect(targets()).toBe("a");
  });

  it("keeps all four columns and no picker at desktop width", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
    expect(container.querySelector('[aria-label="Board column"]')).toBeNull();
    for (const title of ["Active", "Needs attention", "Failed runs", "Done"])
      expect(container.querySelector(`section[aria-label="${title}"]`)).not.toBeNull();
  });
});

describe("WK-06 Work board counts", () => {
  const countOf = (title: string) =>
    container.querySelector(`section[aria-label="${title}"]`)!.querySelector("h2 + span")!.textContent;

  it("counts what the filters leave and says when the Done list is capped", async () => {
    vi.mocked(fetchTasks).mockResolvedValue({
      items: [
        task("a", "Outline release"),
        task("b", "Draft notes"),
        ...Array.from({ length: 30 }, (_, index) => ({ ...task(`d${index}`, `Shipped ${index}`), status: "done" })),
      ],
    } as never);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(countOf("Active")).toBe("2 tasks · 0 runs"));
    expect(countOf("Done")).toBe("25 of 30 tasks shown · 0 runs");

    await setValue("Search loaded work", "notes");
    expect(countOf("Active")).toBe("1 matching task · 0 matching runs");
    expect(countOf("Done")).toBe("0 matching tasks · 0 matching runs");
    expect(container.querySelector('section[aria-label="Done"]')!.textContent).toContain(
      "Nothing here matches the filter.",
    );

    await setValue("Search loaded work", "");
    await setValue("Record type", "run");
    expect(countOf("Active")).toBe("0 runs");
  });
});

describe("23.1 lanes list tasks apart from runs", () => {
  const waitingRun = {
    runId: "run-1",
    workflowKey: "chat.turn.execute",
    status: "waiting",
    payload: { workspaceId: "workspace-a" },
    metadata: { objective: "Plan the launch" },
    updatedAt: "2026-10-06",
  };
  const renderBoard = () =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );

  it("shows a Tasks heading before the task card and a Runs heading before the run card", async () => {
    vi.mocked(fetchDurableRunHistory).mockResolvedValue({ items: [waitingRun] } as never);
    vi.mocked(fetchTasks).mockResolvedValue({
      items: [{ ...task("w", "Waiting task"), status: "blocked" }],
    } as never);
    await renderBoard();
    await vi.waitFor(() => expect(container.textContent).toContain("Plan the launch"));
    const lane = [...container.querySelectorAll("section[aria-label]")].find((section) =>
      section.textContent?.includes("Plan the launch"),
    )!;
    const headings = [...lane.querySelectorAll("h3")].map((heading) => heading.textContent);
    expect(headings).toEqual(["Tasks", "Runs"]);
    const text = lane.textContent ?? "";
    expect(text.indexOf("Tasks")).toBeLessThan(text.indexOf("Waiting task"));
    expect(text.indexOf("Runs")).toBeLessThan(text.indexOf("Plan the launch"));
  });

  it("starts a lane count with At least while more tasks remain unloaded", async () => {
    vi.mocked(fetchTasks).mockResolvedValue({ items: [task("a", "Outline release")], nextCursor: "next" } as never);
    await renderBoard();
    await vi.waitFor(() =>
      expect(container.querySelector('section[aria-label="Active"]')!.querySelector("h2 + span")!.textContent).toBe(
        "At least 1 task · 0 runs",
      ),
    );
  });
});

it("waits for both record types before declaring a column empty", async () => {
  let resolveRuns!: (result: Awaited<ReturnType<typeof fetchDurableRunHistory>>) => void;
  vi.mocked(fetchDurableRunHistory).mockReturnValueOnce(new Promise((resolve) => (resolveRuns = resolve)));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkBoard />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
  const waiting = () => container.querySelector('section[aria-label="Needs attention"]')!;
  expect(waiting().textContent).not.toContain("No recent work in this state.");
  await act(async () => resolveRuns({ items: [] }));
  await vi.waitFor(() => expect(waiting().textContent).toContain("No recent work in this state."));
});

describe("Task refetch", () => {
  it("keeps pagination disabled and restores New task focus when the refetch completes", async () => {
    const initial = { items: [task("a", "Outline release")], nextCursor: "next" } as Awaited<
      ReturnType<typeof fetchTasks>
    >;
    vi.mocked(fetchTasks).mockResolvedValue(initial);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
    await vi.waitFor(() => expect(button("New task").disabled).toBe(false));
    await act(async () => button("New task").click());
    let resolveRefetch!: (result: typeof initial) => void;
    vi.mocked(fetchTasks).mockReturnValueOnce(new Promise((resolve) => (resolveRefetch = resolve)));
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = client.refetchQueries({ predicate: (query) => query.state.dataUpdatedAt > 0 });
    });
    await vi.waitFor(() => expect(button("Load more tasks").disabled).toBe(true));
    await act(async () => button("Load more tasks").click());
    expect(fetchTasks).toHaveBeenCalledTimes(2);
    await act(async () => button("Close new task").click());
    await act(async () => {
      resolveRefetch({ ...initial, items: [{ ...initial.items[0]!, title: "Updated release" }] });
      await refreshing;
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(button("New task")));
    await vi.waitFor(() => expect(button("Load more tasks").disabled).toBe(false));
    expect(container.textContent).toContain("Updated release");
  });
});

it("keeps New task usable while the board refreshes in the background", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkBoard />
      </QueryClientProvider>,
    ),
  );
  const newTask = () => [...container.querySelectorAll("button")].find((item) => item.textContent === "New task")!;
  await vi.waitFor(() => expect(newTask().disabled).toBe(false));
  let settle!: (result: never) => void;
  vi.mocked(fetchTasks).mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
  await act(async () => void client.invalidateQueries({ queryKey: ["tasks"] }));
  await vi.waitFor(() => expect(client.isFetching({ queryKey: ["tasks"] })).toBeGreaterThan(0));
  expect(newTask().disabled).toBe(false);
  await act(async () => settle({ items: [] } as never));
});

describe("WK-12 New task focus", () => {
  it("returns focus to New task when the form closes", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    const newTask = () =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "New task")!;
    await vi.waitFor(() => expect(newTask().disabled).toBe(false));
    await act(async () => newTask().click());
    const close = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Close new task",
    )!;
    await act(async () => close.click());
    expect(document.activeElement).toBe(newTask());
  });
});

describe("WK-N05 empty board", () => {
  it("shows one board-level empty state with New task instead of empty columns", async () => {
    vi.mocked(fetchTasks).mockResolvedValue({ items: [] } as never);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("No tasks or runs yet"));
    for (const title of ["Active", "Needs attention", "Failed runs", "Done"])
      expect(container.querySelector(`section[aria-label="${title}"]`)).toBeNull();
    expect(container.textContent).not.toContain("No recent work in this state.");
    expect(container.querySelector('input[type="search"]')).toBeNull();
    // Bulk selection hides until there are rows.
    expect(
      [...container.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Select tasks"),
    ).toBe(false);
    const empty = [...container.querySelectorAll("section")].find((section) =>
      section.textContent?.startsWith("No tasks or runs yet"),
    )!;
    expect(empty).toBeDefined();
    expect(empty.querySelector('a[href^="/chat"]')?.textContent).toBe("Open Chat");
    const actions = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
      (button) => button.textContent === "New task",
    );
    expect(actions).toHaveLength(1);
    const action = actions[0]!;
    await vi.waitFor(() => expect(action.disabled).toBe(false));
    await act(async () => action.click());
    expect(container.textContent).toContain("Close new task");
    expect(container.textContent).not.toContain("No tasks or runs yet");
  });

  it("keeps a single way to retry a failed first load", async () => {
    vi.mocked(fetchTasks).mockRejectedValueOnce(new Error("Tasks offline"));
    vi.mocked(fetchDurableRunHistory).mockRejectedValueOnce(new Error("Runs offline"));
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Board unavailable"));
    expect(container.textContent).not.toContain("No tasks or runs yet");
    expect(container.querySelector('input[type="search"]')).toBeNull();
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    await act(async () => retry.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
  });

  it("offers Refresh when only one of the two reads failed, though live updates are on", async () => {
    const refresh = () =>
      [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Refresh");
    publishEventStreamStatus({ state: "open", reconnectAttempts: 0 });
    vi.mocked(fetchDurableRunHistory).mockRejectedValueOnce(new Error("Runs offline"));
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
    await vi.waitFor(() => expect(refresh()).toBeDefined());
    await act(async () => refresh()!.click());
    await vi.waitFor(() => expect(refresh()).toBeUndefined());
  });

  it("clears a search across all columns and returns focus to the search field", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
    await setValue("Record type", "run");
    await setValue("Search loaded work", "no matching task");
    expect(container.textContent).toContain("No matching work");
    expect(container.textContent).not.toContain("Nothing here matches the filter.");
    const clear = [...container.querySelectorAll("button")].find((button) => button.textContent === "Clear filters")!;
    await act(async () => clear.click());
    expect(container.textContent).toContain("Outline release");
    expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
  });

  it("keeps the columns once any task is loaded", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <WorkBoard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Outline release"));
    expect(container.textContent).not.toContain("No tasks or runs yet");
    expect(container.querySelector('section[aria-label="Needs attention"]')).not.toBeNull();
    expect(
      [...container.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Select tasks"),
    ).toBe(true);
  });
});
