// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MissionThreadedSessionRailData } from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectNavigation } from "./ProjectNavigation";

const api = vi.hoisted(() => ({
  projects: vi.fn(),
  sessions: vi.fn(),
  navigate: vi.fn(),
  scope: { activeWorkspaceId: "studio", activeCitadelId: "personal" },
}));
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => ({
  fetchChatProjects: api.projects,
  fetchChatSessions: api.sessions,
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => api.scope }));
vi.mock("../../app/cockpit-navigation-context", () => ({ useCockpitNavigation: () => ({ navigate: api.navigate }) }));

const project = { value: "one/2", label: "Offsite" };
const session = {
  sessionId: "s",
  title: "Venue shortlist",
  projectId: project.value,
  workspaceId: "studio",
  scope: "mission",
  lifecycleStatus: "active",
  includeInHistory: true,
};
const rail = {
  selectedSessionId: "s",
  onSelectSession: vi.fn(),
  onSelectProjectId: vi.fn(),
  search: "other project",
} as unknown as MissionThreadedSessionRailData;
const done = vi.fn(),
  all = vi.fn();
let container: HTMLDivElement, root: Root, client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  api.scope.activeWorkspaceId = "studio";
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") || item.textContent) === label,
  );
const click = (label: string) => act(async () => button(label)!.click());
async function flushQueries() {
  // The first expansion loads the list module before the query can start.
  await act(async () => vi.dynamicImportSettled());
  await act(async () => {
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    // TanStack batches subscriber notifications on the next task.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}
async function show(projectOptions?: (typeof project)[]) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ProjectNavigation
          rail={projectOptions ? rail : { ...rail, selectedSessionId: null }}
          projectOptions={projectOptions}
          inSheet
          onOpenProjects={all}
          onDone={done}
        />
      </QueryClientProvider>,
    ),
  );
}

it("reads only the expanded project, validates membership and keeps Recent independent", async () => {
  api.sessions.mockResolvedValueOnce({
    items: [
      session,
      ...[
        { projectId: "other" },
        { workspaceId: "elsewhere" },
        { scope: "external" },
        { lifecycleStatus: "archived" },
        { includeInHistory: false },
      ].map((changes) => ({ ...session, title: "Wrong group", ...changes })),
    ],
    nextCursor: "next",
  });
  await show([project, { value: "none", label: "Unassigned" }, { value: "all", label: "All" }]);
  expect(button("Unassigned")).toBeUndefined();
  expect(button("All")).toBeUndefined();
  expect(api.projects).not.toHaveBeenCalled();
  expect(api.sessions).not.toHaveBeenCalled();
  await click("Offsite");
  await flushQueries();
  expect(button("Venue shortlist")).toBeDefined();
  expect(api.sessions).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceId: "studio",
      citadelId: "personal",
      projectId: project.value,
      view: "active",
      scope: "mission",
    }),
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(button("Wrong group")).toBeUndefined();
  expect(button("Venue shortlist")?.getAttribute("aria-current")).toBe("page");
  expect(done).not.toHaveBeenCalled();
  await click("Venue shortlist");
  expect(rail.onSelectSession).toHaveBeenCalledWith("s");
  expect(rail.onSelectProjectId).not.toHaveBeenCalled();
  expect(done).toHaveBeenCalledOnce();
  api.sessions.mockResolvedValueOnce({ items: [{ ...session, sessionId: "2", title: "Older" }] });
  await click("More conversations");
  await flushQueries();
  expect(button("Older")).toBeDefined();
  expect(document.activeElement).toBe(button("Older"));
  expect(api.sessions.mock.calls.at(-1)?.[0].cursor).toBe("next");
  expect(button("Venue shortlist")).toBeUndefined();
  api.scope.activeWorkspaceId = "other";
  await show([project]);
  expect(button("Older")).toBeUndefined();
  expect(button("Offsite")?.getAttribute("aria-expanded")).toBe("false");
});

it("opens all, creation and encoded project detail and closes the sheet once for each destination", async () => {
  api.sessions.mockResolvedValue({ items: [] });
  await show([project]);
  await click("Projects");
  expect(all).toHaveBeenCalledOnce();
  await click("New project");
  expect(api.navigate).toHaveBeenLastCalledWith("/chat/projects?create=1");
  await click("Offsite");
  await flushQueries();
  await click("Open project");
  expect(api.navigate).toHaveBeenLastCalledWith("/chat/projects/one%2F2");
  expect(done).toHaveBeenCalledTimes(3);
});

it("prefers the refreshed Projects catalog over retained Chat options and keeps it scoped", async () => {
  const record = { projectId: "a", workspaceId: "studio", lifecycleStatus: "active", name: "Active" };
  api.projects.mockResolvedValue({
    items: [
      record,
      { ...record, name: "Other", workspaceId: "other" },
      { ...record, name: "Past", lifecycleStatus: "archived" },
    ],
  });
  await show();
  await flushQueries();
  expect(button("Active")).toBeDefined();
  expect(button("Past")).toBeUndefined();
  expect(button("Other")).toBeUndefined();
  // Projects owns the catalog while the Chat sidebar is unmounted. Returning to Chat can
  // present retained controller options before another controller bootstrap is due.
  await act(async () => root.render(null));
  client.setQueriesData({ queryKey: ["chat-projects"] }, { items: [{ ...record, name: "Created" }] });
  await show([project]);
  expect(button("Created")).toBeDefined();
  expect(button("Offsite")).toBeUndefined();
  api.scope.activeWorkspaceId = "other";
  await show([project]);
  expect(button("Created")).toBeUndefined();
  expect(button("Offsite")).toBeDefined();
});

it("bounds long lists and offers all projects without reading their conversations", async () => {
  await show(Array.from({ length: 300 }, (_, i) => ({ value: String(i), label: "Project " + i })));
  expect(container.querySelectorAll("[aria-expanded]")).toHaveLength(20);
  await click("View all projects");
  expect(all).toHaveBeenCalledOnce();
  expect(api.sessions).not.toHaveBeenCalled();
});

it("keeps keyboard navigation within the visible project rows and recovers focus on retry", async () => {
  api.sessions.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ items: [session] });
  await show([project, { value: "p2", label: "Conference" }]);
  const first = button("Offsite")!;
  first.focus();
  const press = (key: string) =>
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  press("ArrowDown");
  expect(document.activeElement).toBe(button("Conference"));
  press("Home");
  expect(document.activeElement).toBe(first);
  await click("Offsite");
  await flushQueries();
  expect(container.textContent).not.toContain("No active conversations.");
  await click("Couldn’t load conversations. Try again");
  await flushQueries();
  expect(document.activeElement).toBe(button("Venue shortlist"));
  press("End");
  expect(document.activeElement).toBe(button("Conference"));
});

it("does not take focus back from another destination while a page is loading", async () => {
  let finish!: (result: unknown) => void;
  api.sessions.mockResolvedValueOnce({ items: [session], nextCursor: "more" }).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await show([project]);
  await click("Offsite");
  await flushQueries();
  await click("More conversations");
  expect(container.textContent).toContain("Loading conversations…");
  const newProject = button("New project")!;
  newProject.focus();
  finish({ items: [] });
  await flushQueries();
  expect(container.textContent).toContain("No more conversations.");
  expect(document.activeElement).toBe(newProject);
});
