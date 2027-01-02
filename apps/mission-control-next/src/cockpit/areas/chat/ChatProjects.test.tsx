// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { ChatProjectRecord } from "@goatcitadel/contracts";
import { PROJECT_WORKSPACE_PATH_RULE } from "@goatcitadel/contracts";
import { agentRecord } from "../agents/agents.test-support";
import { ChatProjects } from "./ChatProjects";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { commitCockpitNavigation } from "../../app/cockpit-history";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetFormDirtyRegistryForTests } from "../../../features/native-routes/library/use-form-dirty";
import { __resetSessionViewStateForTests } from "../../../hooks/use-session-view-state";
import { notifyGatewayAccessChanged } from "@goatcitadel/mission-control-shared/api/access-scope";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";
import { projectReview, reviewFinding } from "./project-review/review.test-support";

prepareReadyDialogFixture();

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  archive: vi.fn(),
  restore: vi.fn(),
  sessions: vi.fn(),
  createSession: vi.fn(),
  changes: vi.fn(),
  reviews: vi.fn(),
  review: vi.fn(),
}));
const scope = vi.hoisted(() => ({ activeWorkspaceId: "workspace-a", activeCitadelId: "citadel-a" }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => scope }));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (original) => ({
  ...(await original<typeof import("@goatcitadel/mission-control-shared/api/client")>()),
  fetchChatProjects: api.list,
  createChatProject: api.create,
  updateChatProject: api.update,
  archiveChatProject: api.archive,
  restoreChatProject: api.restore,
  fetchChatGeneratedArtifacts: vi.fn().mockResolvedValue({ items: [] }),
  fetchAutonomousActivationGrants: vi.fn().mockResolvedValue({ items: [] }),
  fetchChatSessions: api.sessions,
  createChatSession: api.createSession,
  fetchSettings: vi.fn().mockResolvedValue({ features: { structuredReviewV2Enabled: true } }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/project-code-reviews", () => ({
  fetchProjectChanges: api.changes,
  fetchProjectReviews: api.reviews,
  fetchProjectReview: api.review,
}));
vi.mock("@goatcitadel/mission-control-shared/api/platform", async (original) => {
  const { platformApi } = await import("./project-review/review.test-support");
  return { ...(await original<object>()), ...platformApi };
});
vi.mock("./ProjectRecents", () => ({ ProjectRecents: () => <p>Recent project history</p> }));
const workspaceNames = vi.hoisted(() => ({
  byId: { "workspace-a": "Alpha workspace" } as Record<string, string | undefined>,
}));
vi.mock("../../data/use-workspace-name", () => ({
  useWorkspaceName: (_citadelId: string | undefined, workspaceId: string | undefined) =>
    workspaceNames.byId[workspaceId ?? ""],
}));
vi.mock("../../ui/ClassicOwnerLink", () => ({
  ClassicOwnerLink: ({ href, label }: { href: string; label: string }) => <a href={href}>{label}</a>,
}));
vi.mock("../../../shell-preference", async (original) => ({
  ...(await original<typeof import("../../../shell-preference")>()),
  switchShell: vi.fn(),
}));
const agentsApi = vi.hoisted(() => ({ fetchAgents: vi.fn(async () => ({ items: [] as unknown[] })) }));
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", async (original) => ({
  ...(await original<object>()),
  ...agentsApi,
}));
let root: Root, host: HTMLDivElement, client: QueryClient;
let records: ChatProjectRecord[];
const project = (changes: Partial<ChatProjectRecord> = {}): ChatProjectRecord => ({
  projectId: "project-a",
  workspaceId: "workspace-a",
  name: "Project Alpha",
  workspacePath: "projects/alpha",
  description: "Alpha description",
  color: "teal",
  revision: 2,
  lifecycleStatus: "active",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  ...changes,
});
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <ChatProjects />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  await flush();
}
async function click(label: string) {
  const node = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);
  expect(node, label).toBeDefined();
  await act(async () => node!.click());
  await flush();
}
async function input(label: string, value: string) {
  const node =
    document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) ??
    [...document.querySelectorAll<HTMLInputElement>("input")].find((item) =>
      document.querySelector(`label[for="${item.id}"]`)?.textContent?.startsWith(label),
    );
  expect(node, label).toBeDefined();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(node, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  __resetSessionViewStateForTests();
  __resetSessionDraftsForTests();
  __resetFormDirtyRegistryForTests();
  window.localStorage.clear();
  Object.assign(scope, { activeWorkspaceId: "workspace-a", activeCitadelId: "citadel-a" });
  records = [project()];
  api.list.mockImplementation(async () => ({ items: records }));
  api.sessions.mockResolvedValue({ items: [] });
  api.changes.mockResolvedValue({ projectId: "project-a", state: "unchanged", changedFiles: 0 });
  api.reviews.mockResolvedValue({ items: [] });
  api.create.mockImplementation(async (value) => {
    const result = project({ ...value, projectId: "created", revision: 1 });
    records = [...records, result];
    return result;
  });
  api.update.mockImplementation(async (id, value) => {
    const result = project({ ...value, projectId: id, revision: value.expectedRevision + 1 });
    records = [result];
    return result;
  });
  api.archive.mockImplementation(async () => {
    records = [project({ lifecycleStatus: "archived", revision: 3 })];
    return records[0];
  });
  api.restore.mockImplementation(async () => {
    records = [project({ revision: 4 })];
    return records[0];
  });
  window.history.replaceState(null, "", "/chat/projects?shell=cockpit");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  __resetSessionDraftsForTests();
  __resetFormDirtyRegistryForTests();
});
it("keeps one project overview and fanout sibling through repeated revision and caller changes", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  for (const revision of [3, 4, 5]) {
    records = [project({ revision })];
    await act(async () => {
      await client.invalidateQueries();
    });
    await flush();
    expect(host.querySelectorAll('[aria-label="Project overview"]')).toHaveLength(1);
    expect(host.querySelectorAll('[aria-label="Automatic fan-out"]')).toHaveLength(1);
  }
  await act(async () => notifyGatewayAccessChanged());
  await flush();
  expect(host.querySelectorAll('[aria-label="Project overview"]')).toHaveLength(1);
  expect(window.location.pathname).toBe("/chat/projects/project-a");
});
it("opens the requested create view directly and cancels without creating a project", async () => {
  window.history.replaceState(null, "", "/chat/projects?create=1&shell=cockpit");
  await render();
  expect(host.querySelector('[aria-label="Create project"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Search projects"]')).toBeNull();
  await click("Cancel");
  expect(window.location.search).not.toContain("create");
  expect(host.querySelector('[aria-label="Search projects"]')).toBeTruthy();
  expect(api.create).not.toHaveBeenCalled();
});

it("offers a direct way back from empty search results and restores focus", async () => {
  await render();
  await input("Search projects", "does-not-match");
  expect(host.textContent).toContain("No projects match this view.");
  await click("Show all projects");
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search projects"]')!;
  expect(search.value).toBe("");
  expect(document.activeElement).toBe(search);
  expect(host.textContent).not.toContain("No projects match this view.");
});

it("does not suggest the catalog is empty when the initial read failed", async () => {
  api.list.mockRejectedValueOnce(new Error("Disconnected"));
  await render();
  expect(host.textContent).toContain("Select Refresh projects to try again.");
  expect(host.querySelector('[aria-label="Search projects"]')).toBeNull();
  expect(host.textContent).not.toContain("No projects yet");
});

it("reads only the scoped canonical list, creates all public fields, and opens the returned detail", async () => {
  await render();
  expect(api.list).toHaveBeenCalledWith(
    "all",
    300,
    "workspace-a",
    "citadel-a",
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  await click("New project");
  await click("Create project");
  expect(api.create).not.toHaveBeenCalled();
  expect(host.textContent).toContain("required");
  await input("Project name", "New Alpha");
  await input("Workspace path", "projects/new");
  await input("Project description", "Preserved context");
  await input("Project color", "blue");
  await click("Create project");
  expect(api.create).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "workspace-a",
    citadelId: "citadel-a",
    name: "New Alpha",
    workspacePath: "projects/new",
    description: "Preserved context",
    color: "blue",
    preferredAgentIds: [],
  });
  expect(window.location.pathname).toBe("/chat/projects/created");
  expect(host.textContent).toContain("New Alpha");
});
it("preserves missing and foreign detail URLs without silently selecting another project", async () => {
  records.push(project({ projectId: "foreign", workspaceId: "workspace-b" }));
  window.history.replaceState(null, "", "/chat/projects/foreign");
  await render();
  expect(host.textContent).toContain("Project unavailable in this scope");
  expect(window.location.pathname).toBe("/chat/projects/foreign");
  expect(host.querySelector('[aria-label="Edit project"]')).toBeNull();
});
it("pins locally and reviews archive Cancel0 / confirm1 with the canonical revision, then restores", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  await click("Pin project");
  expect(host.textContent).toContain("Unpin project");
  await click("Archive project");
  await click("Cancel");
  expect(api.archive).not.toHaveBeenCalled();
  await click("Archive project");
  await click("Confirm archive");
  expect(api.archive).toHaveBeenCalledExactlyOnceWith("project-a", 2);
  expect(host.textContent).toContain("Archived project");
  await click("All projects");
  await click("Archived");
  expect(host.textContent).toContain("Project Alpha");
  await act(async () => {
    commitCockpitNavigation("/chat/projects/project-a");
  });
  await flush();
  await click("Restore project");
  await click("Confirm restore");
  expect(api.restore).toHaveBeenCalledExactlyOnceWith("project-a", 3);
  expect(host.textContent).toContain("Active project");
});
it("keeps a conflicting edit draft, exposes fresh fields and only retries after explicit revision reconciliation", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  await click("Edit project");
  await input("Project name", "My draft");
  const savedPath = `projects/${"long-directory-segment".repeat(12)}/canonical`;
  const conflictError = `Revision conflict at ${savedPath}`;
  api.update.mockImplementationOnce(async () => {
    records = [project({ name: "Concurrent edit", workspacePath: savedPath, revision: 7 })];
    throw new Error(conflictError);
  });
  await click("Save project");
  expect(api.update).toHaveBeenCalledWith(
    "project-a",
    expect.objectContaining({ name: "My draft", expectedRevision: 2 }),
  );
  expect(host.textContent).toContain("Current saved project: Concurrent edit");
  expect(host.textContent).toContain(savedPath);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(conflictError);
  expect([...host.querySelectorAll("input")].some((item) => item.value === "projects/alpha")).toBe(true);
  expect([...host.querySelectorAll("input")].some((item) => item.value === "My draft")).toBe(true);
  await click("Use current version with my draft");
  await click("Save project");
  expect(api.update).toHaveBeenLastCalledWith(
    "project-a",
    expect.objectContaining({ name: "My draft", expectedRevision: 7 }),
  );
});
it("native dirty leave Cancel preserves draft and destination; discard continues once", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  await click("Edit project");
  await input("Project name", "Unsaved edit");
  await click("All projects");
  expect(document.body.textContent).toContain("Unsaved changes");
  await click("Cancel");
  expect(window.location.pathname).toBe("/chat/projects/project-a");
  expect([...host.querySelectorAll("input")].some((item) => item.value === "Unsaved edit")).toBe(true);
  await click("All projects");
  await click("Discard changes");
  expect(window.location.pathname).toBe("/chat/projects");
  expect(api.update).not.toHaveBeenCalled();
});
it("does not publish a late create into another workspace", async () => {
  let complete!: (value: ChatProjectRecord) => void;
  api.create.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await render();
  await click("New project");
  await input("Project name", "Delayed");
  await input("Workspace path", "projects/late");
  await click("Create project");
  scope.activeWorkspaceId = "workspace-b";
  await render();
  await act(async () => complete(project({ projectId: "late" })));
  await flush();
  expect(window.location.pathname).toBe("/chat/projects");
  expect(host.textContent).not.toContain("Delayed");
});
it("invalidates an archive review on caller access change before persistence", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  await click("Archive project");
  await act(async () => notifyGatewayAccessChanged());
  await flush();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(api.archive).not.toHaveBeenCalled();
});
it("opens the exact conversation for the existing reviewed assignment owner", async () => {
  api.sessions.mockResolvedValue({
    items: [{ sessionId: "conversation-a", workspaceId: "workspace-a", title: "Unassigned chat", revision: 1 }],
  });
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  // The assignable conversations arrive from the sessions read; under load the 15 ms settle is not enough, and
  // selecting a value the <select> does not list yet leaves the assignment empty and the review button disabled.
  const option = await vi.waitFor(
    () => {
      const node = host.querySelector<HTMLOptionElement>(
        '[aria-label="Conversation to assign"] option[value="conversation-a"]',
      );
      expect(node, "assignable conversation option").not.toBeNull();
      return node!;
    },
    { timeout: 5000 },
  );
  const select = option.closest("select")!;
  await act(async () => {
    select.value = "conversation-a";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Review conversation assignment");
  expect(new URLSearchParams(window.location.search).get("sessionId")).toBe("conversation-a");
  expect(new URLSearchParams(window.location.search).get("assignProjectId")).toBe("project-a");
  expect(window.location.pathname).toBe("/chat");
});

it("names the workspace in the Projects intro and keeps its id only as a technical title", async () => {
  workspaceNames.byId = { "workspace-a": "Alpha workspace" };
  await render();
  const intro = () => document.querySelector<HTMLElement>('[data-area-header] [title="workspace-a"]');
  expect(intro()?.textContent).toBe("Organize Chat context for Alpha workspace.");
  workspaceNames.byId = {};
  await render();
  expect(intro()?.textContent).toBe("Organize Chat context for this workspace.");
});

it("renders the recents and import siblings without a duplicate React key", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await render();
    const messages = errors.mock.calls.map((call) => call.map(String).join(" "));
    expect(messages.filter((message) => message.includes("same key"))).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});

it("titles the page with AreaHeader: New project leads, then Refresh, with no governance link row", async () => {
  await render();
  const header = host.querySelector<HTMLElement>("[data-area-header]");
  expect(header?.querySelector("h1")?.textContent).toBe("Projects");
  const actions = [...header!.querySelectorAll("button")].map((button) => button.textContent);
  expect(actions.slice(0, 2)).toEqual(["New project", "Refresh projects"]);
  expect(host.querySelectorAll("h1")).toHaveLength(1);
  expect(host.querySelector('[aria-label="Project governance"]')).toBeNull();
  expect(host.querySelector('[aria-label="Projects in Chat"]')?.className).toContain("max-w-5xl");
});

it("shows one empty state and no search, views or list when the workspace has no projects", async () => {
  records = [];
  await render();
  expect(host.textContent).toContain("No projects yet");
  expect([...host.querySelectorAll("h2")].filter((heading) => heading.textContent === "No projects yet")).toHaveLength(
    1,
  );
  expect(host.querySelector('input[aria-label="Search projects"]')).toBeNull();
  expect(host.querySelector('[aria-label="Project views"]')).toBeNull();
  expect(host.querySelector('[aria-label="Projects"]')).toBeNull();
  expect(host.textContent).not.toContain("No projects match this view.");
});

it("renders rows as hairline-separated items, not bordered cards", async () => {
  records = [project(), project({ projectId: "project-b", name: "Project Beta" })];
  await render();
  const rows = [...host.querySelectorAll('[aria-label="Projects"] article')];
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.className).toContain("border-b border-line-subtle");
    expect(row.className).not.toMatch(/\brounded-(?:md|lg|xl)\b/);
    // The last row drops its hairline so the list has no trailing rule.
    expect(row.className).toContain("[li:last-child_&]:border-b-0");
  }
});
it("refuses a drive-letter folder with the plain rule and sends nothing", async () => {
  await render();
  await click("New project");
  await input("Project name", "Drive");
  await input("Workspace path", "C:/Windows/Temp/x");
  await click("Create project");
  expect(api.create).not.toHaveBeenCalled();
  expect(host.textContent).toContain(PROJECT_WORKSPACE_PATH_RULE);
  await input("Workspace path", "../../outside");
  await click("Create project");
  expect(api.create).not.toHaveBeenCalled();
  expect(host.textContent).toContain(PROJECT_WORKSPACE_PATH_RULE);
  await input("Workspace path", "projects/review");
  await click("Create project");
  expect(api.create).toHaveBeenCalledTimes(1);
});
it("explains the folder field and joins a Gateway refusal to the draft sentence with one full stop", async () => {
  await render();
  await click("New project");
  expect(host.textContent).toContain("A folder inside the workspace folder, written relative to it.");
  expect(document.querySelector<HTMLInputElement>('input[placeholder="projects/website"]')).not.toBeNull();
  api.create.mockRejectedValueOnce(new Error("Something was refused"));
  await input("Project name", "Refused");
  await input("Workspace path", "projects/refused");
  await click("Create project");
  const text = host.textContent ?? "";
  expect(text).toContain("Your draft is preserved. Check the saved project before retrying.");
  expect(text).not.toMatch(/\.\.\s*Your draft/);
  expect(text).not.toMatch(/refused\s+Your draft/i);
  expect(text).toMatch(/\.\s*Your draft is preserved/);
});
it("warns about a saved folder outside the workspace folder and still saves other edits", async () => {
  records = [project({ workspacePath: "C:/legacy" })];
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  expect(host.textContent).toContain(
    "This project's folder is outside the workspace folder. Edit the project and choose a folder inside it, for example projects/website.",
  );
  await click("Edit project");
  await input("Project description", "Only the description");
  await click("Save project");
  expect(api.update).toHaveBeenCalledWith(
    "project-a",
    expect.objectContaining({ workspacePath: "C:/legacy", description: "Only the description" }),
  );
});
it("shows a kept project draft on the project page and clears it when saved", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  expect(host.textContent).not.toContain("Unsaved draft");
  await click("Edit project");
  await input("Project description", "Typed but not saved");
  await click("Cancel");
  await click("Keep draft and close");
  expect([...host.querySelectorAll("button")].some((item) => item.textContent === "Edit project · Unsaved draft")).toBe(
    true,
  );
  expect(host.textContent).toContain("You have an unsaved draft of this project. Open Edit project to finish it.");
  await click("Edit project · Unsaved draft");
  expect([...host.querySelectorAll("input")].some((item) => item.value === "Typed but not saved")).toBe(true);
  await click("Save project");
  expect(api.update).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("Unsaved draft");
});

it("names the workspace in the archive review and shows its confirm as the main action", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  workspaceNames.byId = { "workspace-a": "Alpha workspace" };
  await render();
  await click("Archive project");
  expect(document.body.textContent).toContain("Review Project Alpha in Alpha workspace.");
  expect(document.body.textContent).not.toContain("workspace-a");
  const confirm = [...document.querySelectorAll("button")].find((node) => node.textContent === "Confirm archive");
  expect(confirm?.className).toContain("bg-accent");
  expect(confirm?.className).not.toContain("status-failed");
});

it("never shows a raw workspace id in the project review or editor when the name is unknown", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  workspaceNames.byId = {};
  await render();
  await click("Edit project");
  expect(document.body.textContent).toContain("In this workspace. Project context");
  expect(document.body.textContent).not.toContain("Workspace workspace-a. Project context");
  await click("Archive project");
  expect(document.body.textContent).toContain("Review Project Alpha in this workspace.");
  expect(document.querySelector("[role=dialog]")?.textContent).not.toContain("workspace-a");
});

it("names a project's preferred agents, and saves the list as it was put in order", async () => {
  agentsApi.fetchAgents.mockResolvedValue({
    items: [
      agentRecord({ agentId: "qa", name: "QA" }),
      agentRecord({ agentId: "writer", name: "Writer" }),
      agentRecord({ agentId: "old", name: "Old", lifecycleStatus: "archived" }),
    ],
  });
  records = [project({ preferredAgentIds: ["qa", "gone"] })];
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  expect(host.textContent).toContain("Preferred agents: QA, An agent you deleted");
  await click("Edit project");
  const labelled = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const add = [...host.querySelectorAll("select")].find((node) => node.textContent?.includes("Add an agent"))!;
  // Neither an agent that is listed already nor an archived one is offered.
  expect([...add.options].map((option) => option.textContent)).toEqual(["Add an agent", "Writer"]);
  await act(async () => {
    add.value = "writer";
    add.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(labelled("Move QA up").disabled).toBe(true);
  await act(async () => labelled("Remove An agent you deleted").click());
  await act(async () => labelled("Move Writer up").click());
  await click("Save project");
  expect(api.update).toHaveBeenCalledWith(
    "project-a",
    expect.objectContaining({ preferredAgentIds: ["writer", "qa"], expectedRevision: 2 }),
  );
});

it("names the workspace in the project editor", async () => {
  window.history.replaceState(null, "", "/chat/projects/project-a");
  workspaceNames.byId = { "workspace-a": "Alpha workspace" };
  await render();
  await click("Edit project");
  expect(document.body.textContent).toContain("In Alpha workspace. Project context");
});

it("offers a code review of the project's folder, and opens the editor with the keyboard in it when there is none", async () => {
  api.changes.mockResolvedValue({ projectId: "project-a", state: "missing", changedFiles: 0 });
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  const review = [...host.querySelectorAll("section")].find(
    (section) => section.querySelector("h2")?.textContent === "Code review",
  )!;
  await vi.waitFor(() => expect(review.textContent).toContain("can't find this project's folder"));
  expect(api.changes).toHaveBeenCalledWith(
    { projectId: "project-a", workspaceId: "workspace-a", citadelId: "citadel-a" },
    expect.anything(),
  );

  await act(async () => review.querySelector("button")!.click());

  expect(document.activeElement?.closest("section")?.getAttribute("aria-label")).toBe("Edit project");
});

it("looks for changes in the new folder as soon as it is saved", async () => {
  api.changes.mockResolvedValueOnce({ projectId: "project-a", state: "missing", changedFiles: 0 });
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  await vi.waitFor(() => expect(host.textContent).toContain("can't find this project's folder"));
  await click("Edit project");
  await input("Workspace path", "projects/website");
  await click("Save project");

  await vi.waitFor(() => expect(host.textContent).toContain("Nothing changed since the last commit."));
  expect(host.textContent).not.toContain("can't find this project's folder");
});

it("moves the keyboard to the page of the code review that a link opens", async () => {
  const later = projectReview({ reviewRunId: "review-2", createdAt: "2026-12-26T18:00:00.000Z" });
  const finding = reviewFinding({ status: "fix_requested", fixRequestedAt: "2026-12-26T17:00:00.000Z" });
  const earlier = projectReview({ findings: [finding], changedFiles: ["src/refunds.ts"] });
  api.reviews.mockResolvedValue({ items: [later, earlier] });
  api.review.mockImplementation(async (_project, id) => (id === "review-2" ? later : earlier));
  const follow = async (words: string) => {
    const link = await vi.waitFor(() => {
      const found = [...host.querySelectorAll("a")].find((item) => item.textContent?.startsWith(words));
      expect(found, words).toBeDefined();
      return found!;
    });
    link.focus();
    await act(async () => link.click());
    await vi.waitFor(() => expect(link.isConnected).toBe(false));
  };
  const titleHasKeyboard = () =>
    vi.waitFor(() => {
      expect(document.activeElement?.tagName).toBe("H1");
      expect(document.activeElement?.textContent).toBe("Code review of Shop website");
    });
  window.history.replaceState(null, "", "/chat/projects/project-a");
  await render();
  await follow("1 file");
  expect(window.location.pathname).toBe("/chat/projects/project-a/reviews/review-1");
  await titleHasKeyboard();

  await follow("Open the later review");
  expect(window.location.pathname).toBe("/chat/projects/project-a/reviews/review-2");
  await titleHasKeyboard();
});

it("opens a code review at its own address, in the workspace that is open", async () => {
  api.review.mockRejectedValue(new Error("Not one of this project's reviews."));
  window.history.replaceState(null, "", "/chat/projects/project%20a/reviews/review%201");
  await render();

  expect(host.querySelector("h1")?.textContent).toBe("Code review");
  expect(host.textContent).toContain("Not one of this project's reviews.");
  expect(api.review).toHaveBeenCalledWith(
    { projectId: "project a", workspaceId: "workspace-a", citadelId: "citadel-a" },
    "review 1",
    expect.anything(),
  );
  expect(api.list).not.toHaveBeenCalled();
});
