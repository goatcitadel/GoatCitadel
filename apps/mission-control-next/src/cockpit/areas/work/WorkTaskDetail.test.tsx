// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { TaskRecord } from "@goatcitadel/mission-control-shared/api/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchTask,
  fetchTaskActivities,
  fetchTaskDeliverables,
  resolveTaskDistress,
  updateTask,
} from "@goatcitadel/mission-control-shared/api/tasks";
import { fetchAgents } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { queryKeys } from "../../data/query-keys";
import { WorkTaskDetail } from "./WorkTaskDetail";
import { __resetTaskMutationsForTests } from "../../../features/native-routes/ops/task-mutation-state";

vi.mock("@goatcitadel/mission-control-shared/api/tasks", () => ({
  fetchTask: vi.fn(),
  fetchTaskActivities: vi.fn(),
  fetchTaskDeliverables: vi.fn(),
  resolveTaskDistress: vi.fn(),
  updateTask: vi.fn(),
  addTaskDeliverable: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({ fetchAgents: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace-a" }),
}));
vi.mock("../../app/use-cockpit-route", () => ({
  useCockpitRoute: () => ({ navigate: vi.fn() }),
}));
vi.mock("../../ui/Dialog", () => ({
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: React.ReactNode }) =>
    open ? (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ) : null,
}));

const task = (overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  taskId: "task-a",
  revision: 2,
  workspaceId: "workspace-a",
  title: "Scoped task",
  status: "review",
  priority: "normal",
  createdAt: "2026-09-29T00:00:00.000Z",
  updatedAt: "2026-09-29T01:00:00.000Z",
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  __resetTaskMutationsForTests();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(fetchTaskActivities).mockResolvedValue({ items: [] });
  vi.mocked(fetchTaskDeliverables).mockResolvedValue({ items: [] });
  vi.mocked(fetchAgents).mockResolvedValue({ items: [] });
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.clearAllMocks();
});

async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkTaskDetail taskId="task-a" />
      </QueryClientProvider>,
    ),
  );
}

describe("Work task detail", () => {
  it("offers to record a deliverable for a manual task and points the Done hint at it", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task());
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Record a deliverable"));
    expect(container.textContent).toContain("Done needs at least one deliverable.");
    expect(container.textContent).not.toContain("The option appears once one is recorded.");
    const jump = [...container.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Record a deliverable",
    )!;
    await act(async () => jump.click());
    expect(document.activeElement?.id).toBe("task-deliverable-title");
  });

  it("leaves deliverables to the run when a run handles the task", async () => {
    vi.mocked(fetchTask).mockResolvedValue(
      task({ agenticContext: { durableRunId: "run-1" } as TaskRecord["agenticContext"] }),
    );
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Scoped task"));
    expect(container.querySelector("#task-deliverable-title")).toBeNull();
  });

  it("words an empty task page as nothing recorded and says where to add a deliverable", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task());
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("No activity recorded for this task."));
    expect(container.textContent).toContain("No deliverables recorded. Add one with Record a deliverable below.");
    expect(container.textContent).not.toContain("were returned");
  });

  it("does not point at a form that a run-handled task does not have", async () => {
    vi.mocked(fetchTask).mockResolvedValue(
      task({ agenticContext: { durableRunId: "run-1" } as TaskRecord["agenticContext"] }),
    );
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("No deliverables recorded."));
    expect(container.textContent).not.toContain("Add one with");
  });

  it("withholds a foreign record and does not request its detail evidence", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task({ workspaceId: "workspace-b", title: "PRIVATE TASK" }));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Task outside this workspace"));
    expect(container.textContent).not.toContain("PRIVATE TASK");
    expect(fetchTaskActivities).not.toHaveBeenCalled();
    expect(fetchTaskDeliverables).not.toHaveBeenCalled();
  });

  it("rechecks the exact revision before changing a manually owned board status", async () => {
    vi.mocked(fetchTask)
      .mockResolvedValueOnce(task())
      .mockResolvedValueOnce(task({ revision: 3 }));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Scoped task"));
    const select = container.querySelector("select");
    if (!select) throw new Error("Missing status selector");
    await act(async () => {
      select.value = "blocked";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const review = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save task status",
    );
    if (!review) throw new Error("Missing review control");
    await act(async () => review.click());
    await vi.waitFor(() => expect(container.textContent).toContain("This task changed"));
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("sends a confirmed scoped revision to the task owner", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task());
    const saved = task({ revision: 3, status: "blocked" });
    vi.mocked(updateTask).mockImplementation(async () => {
      vi.mocked(fetchTask).mockResolvedValue(saved);
      return saved;
    });
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Scoped task"));
    const select = container.querySelector("select");
    if (!select) throw new Error("Missing status selector");
    await act(async () => {
      select.value = "blocked";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const review = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save task status",
    );
    if (!review) throw new Error("Missing review control");
    await act(async () => review.click());
    await vi.waitFor(() =>
      expect(updateTask).toHaveBeenCalledWith("task-a", {
        workspaceId: "workspace-a",
        expectedRevision: 2,
        status: "blocked",
      }),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Task moved to Blocked"));
  });

  it("keeps the edit form enabled and the typed draft intact during a background refetch", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task());
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Scoped task"));
    const fieldset = container.querySelector("fieldset");
    if (!fieldset) throw new Error("Missing edit fieldset");
    await vi.waitFor(() => expect(fieldset.disabled).toBe(false));
    const title = container.querySelector<HTMLInputElement>('section[aria-label="Task details editor"] input');
    if (!title) throw new Error("Missing title input");
    await act(async () => {
      title.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(title, "Scoped task, edited");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(title.value).toBe("Scoped task, edited");
    // The 30 s poll and realtime invalidations re-read the task while the operator is typing.
    vi.mocked(fetchTask).mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["tasks", "work-task"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(client.getQueryState(["tasks", "work-task", "workspace-a", "task-a"])?.fetchStatus).toBe("fetching");
    expect(fieldset.disabled).toBe(false);
    expect(title.disabled).toBe(false);
    expect(title.value).toBe("Scoped task, edited");
    expect(document.activeElement).toBe(title);
  });

  it("keeps status mutation unavailable when a runtime execution owns the task", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task({ agenticContext: { runId: "run-a" } }));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("A run is handling this task"));
    expect(container.querySelector("select")).toBeNull();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("links a Chat delegation's conversation, not a run page, in the owner notices", async () => {
    vi.mocked(fetchTask).mockResolvedValue(
      task({
        agenticContext: { runId: "delegation-run-1", parentSessionId: "s-1" } as TaskRecord["agenticContext"],
      }),
    );
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("A Chat delegation is handling this task."));
    const hrefs = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href") ?? "");
    expect(hrefs.some((href) => href.startsWith("/chat?sessionId=s-1"))).toBe(true);
    expect(hrefs.some((href) => href.includes("/work/runs/"))).toBe(false);
    for (const before of ["changing execution state", "changing ownership", "editing board details"])
      expect(container.textContent).toContain(`before ${before}.`);
  });

  it("points a runtime-owned task with nothing recorded at Work history", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task({ agenticContext: { runId: "run-a" } }));
    await render();
    await vi.waitFor(() =>
      expect(container.textContent).toContain("A run is handling this task, but no link to it was recorded."),
    );
    expect([...container.querySelectorAll("a")].some((link) => link.textContent === "Open Work history")).toBe(true);
  });

  describe("warnings", () => {
    const warning = {
      signalId: "signal-1",
      code: "tool_error",
      severity: "warn",
      title: "Tool failed",
      summary: "The file could not be read.",
      createdAt: "2026-09-29T00:30:00.000Z",
    } as const;
    const dismiss = () =>
      [...container.querySelectorAll("button")].find((item) => item.textContent === "Dismiss warning");

    it("dismisses a warning against the task revision on screen and drops it from the page", async () => {
      vi.mocked(fetchTask).mockResolvedValue(task({ distressSignals: [warning] }));
      vi.mocked(resolveTaskDistress).mockImplementation(async () => {
        const saved = task({
          revision: 3,
          distressSignals: [{ ...warning, resolvedAt: "2026-09-29T02:00:00.000Z", resolvedBy: "operator" }],
        });
        vi.mocked(fetchTask).mockResolvedValue(saved);
        return saved;
      });
      await render();
      await vi.waitFor(() => expect(container.textContent).toContain("Tool failed: The file could not be read."));
      await act(async () => dismiss()!.click());
      expect(resolveTaskDistress).toHaveBeenCalledExactlyOnceWith("task-a", "signal-1", {
        expectedRevision: 2,
        workspaceId: "workspace-a",
      });
      await vi.waitFor(() => expect(container.textContent).not.toContain("Tool failed"));
    });

    it("keeps the warning, says why, and reads the task again when the dismissal is refused", async () => {
      vi.mocked(fetchTask).mockResolvedValue(task({ distressSignals: [warning] }));
      vi.mocked(resolveTaskDistress).mockRejectedValue(new Error("The task changed."));
      await render();
      await vi.waitFor(() => expect(dismiss()).toBeDefined());
      const reads = vi.mocked(fetchTask).mock.calls.length;
      await act(async () => dismiss()!.click());
      await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("not dismissed"));
      expect(container.textContent).toContain("Tool failed");
      expect(vi.mocked(fetchTask).mock.calls.length).toBeGreaterThan(reads);
    });

    it("says nothing when the answer was lost but the task shows the warning was dismissed", async () => {
      const second = { ...warning, signalId: "signal-2", title: "Helper stopped replying" };
      vi.mocked(fetchTask).mockResolvedValue(task({ distressSignals: [warning, second] }));
      vi.mocked(resolveTaskDistress).mockImplementation(async () => {
        const saved = task({
          revision: 3,
          distressSignals: [{ ...warning, resolvedAt: "2026-09-29T02:00:00.000Z" }, second],
        });
        vi.mocked(fetchTask).mockResolvedValue(saved);
        throw new Error("The connection was lost.");
      });
      await render();
      await vi.waitFor(() => expect(dismiss()).toBeDefined());
      await act(async () => dismiss()!.click());
      await vi.waitFor(() => expect(container.textContent).not.toContain("Tool failed"));
      await vi.waitFor(() => expect(dismiss()!.disabled).toBe(false));
      expect(container.textContent).toContain("Helper stopped replying");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it("moves focus to the page heading when the task can't be read again after a dismissal", async () => {
      vi.mocked(fetchTask).mockResolvedValue(task({ distressSignals: [warning] }));
      vi.mocked(resolveTaskDistress).mockImplementation(async () => {
        vi.mocked(fetchTask).mockRejectedValue(new Error("Offline"));
        return task({ revision: 3 });
      });
      // A slower list refresh, so the warnings are gone from the page before the dismissal settles.
      const list = new QueryObserver(client, {
        queryKey: queryKeys.workTasks("workspace-a"),
        queryFn: () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
      });
      const stopList = list.subscribe(() => undefined);
      await vi.waitFor(() => expect(list.getCurrentResult().isSuccess).toBe(true));
      await render();
      await vi.waitFor(() => expect(dismiss()).toBeDefined());
      dismiss()!.focus();
      await act(async () => dismiss()!.click());
      await vi.waitFor(() => expect(container.textContent).toContain("Task unavailable"));
      await vi.waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
      stopList();
    });

    it("names each button by its warning and hands focus to the one beside it when it goes away", async () => {
      const second = { ...warning, signalId: "signal-2", title: "Helper stopped replying" };
      const third = { ...warning, signalId: "signal-3", title: "Page did not load" };
      vi.mocked(fetchTask).mockResolvedValue(task({ distressSignals: [warning, second, third] }));
      vi.mocked(resolveTaskDistress).mockImplementation(async (_taskId, signalId) => {
        const current = await vi.mocked(fetchTask)("task-a", "workspace-a");
        const saved = task({
          revision: current.revision + 1,
          distressSignals: current.distressSignals!.map((signal) =>
            signal.signalId === signalId ? { ...signal, resolvedAt: "2026-09-29T02:00:00.000Z" } : signal,
          ),
        });
        vi.mocked(fetchTask).mockResolvedValue(saved);
        return saved;
      });
      await render();
      const named = (title: string) =>
        container.querySelector<HTMLButtonElement>(`button[aria-label="Dismiss warning: ${title}"]`);
      await vi.waitFor(() => expect(named("Tool failed")).not.toBeNull());
      const press = async (title: string) => {
        named(title)!.focus();
        await act(async () => named(title)!.click());
      };
      await press("Helper stopped replying");
      await vi.waitFor(() => expect(named("Helper stopped replying")).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(named("Page did not load")));
      await press("Page did not load");
      await vi.waitFor(() => expect(named("Page did not load")).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(named("Tool failed")));
      await press("Tool failed");
      await vi.waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
    });

    it("offers dismissal on a task a run is handling", async () => {
      vi.mocked(fetchTask).mockResolvedValue(
        task({ distressSignals: [warning], agenticContext: { runId: "run-a" } as TaskRecord["agenticContext"] }),
      );
      await render();
      await vi.waitFor(() => expect(dismiss()).toBeDefined());
    });
  });

  it("links the durable run when one is recorded", async () => {
    vi.mocked(fetchTask).mockResolvedValue(
      task({ agenticContext: { durableRunId: "run-1" } as TaskRecord["agenticContext"] }),
    );
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("A run is handling this task. Review its run"));
    // The three owner notices each link it once; the page adds no second link of its own.
    const links = [...container.querySelectorAll("a")].filter((link) => link.textContent === "Open linked run");
    expect(links).toHaveLength(3);
  });
});

describe("WK-10 task activity count", () => {
  it("says how much activity is shown and offers the rest", async () => {
    vi.mocked(fetchTask).mockResolvedValue(task());
    vi.mocked(fetchTaskActivities).mockResolvedValue({
      items: Array.from({ length: 25 }, (_, index) => ({
        activityId: `activity-${index}`,
        taskId: "task-a",
        activityType: "comment",
        message: `Note ${index}`,
        createdAt: "2026-09-29T01:00:00.000Z",
      })),
    } as never);
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Showing the latest 20 of 25 activities."));
    expect(container.textContent).not.toContain("Note 24");
    const toggle = [...container.querySelectorAll("button")].find((item) => item.textContent === "Show all 25")!;
    await act(async () => toggle.click());
    expect(container.textContent).toContain("Note 24");
    expect(container.textContent).toContain("Showing all 25 activities.");
  });
});
