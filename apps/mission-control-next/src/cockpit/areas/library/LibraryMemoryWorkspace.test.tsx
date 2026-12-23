// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryLearningRecord } from "@goatcitadel/contracts";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { LibraryMemoryWorkspace } from "./LibraryMemoryWorkspace";

const api = vi.hoisted(() => ({ load: vi.fn(), fetchMemoryItems: vi.fn(), fetchTrustedMemoryLearnings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/memory", async (original) => ({
  ...(await original<typeof import("@goatcitadel/mission-control-shared/api/memory")>()),
  fetchMemoryItems: api.fetchMemoryItems,
  fetchTrustedMemoryLearnings: api.fetchTrustedMemoryLearnings,
}));
vi.mock("./library-resources", async (original) => ({
  ...(await original<typeof import("./library-resources")>()),
  loadLibraryResources: api.load,
}));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", async (original) => ({
  ...(await original<object>()),
  fetchWorkspaces: async () => ({ items: [] }),
}));
vi.mock("./LibraryMemoryProposals", () => ({ LibraryMemoryProposals: () => <p>proposals</p> }));
vi.mock("./LibraryMemoryBatch", () => ({ LibraryMemoryBatch: () => <p>bulk actions</p> }));
vi.mock("./LibraryMemoryEditor", () => ({
  LibraryMemoryEditor: ({ itemId }: { itemId: string }) => <p>editor {itemId}</p>,
}));
vi.mock("../../ui/Sheet", () => ({
  Sheet: ({
    open,
    title,
    closeLabel,
    onOpenChange,
    children,
  }: {
    open: boolean;
    title: string;
    closeLabel: string;
    onOpenChange: (open: boolean) => void;
    children: ReactNode;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <button type="button" onClick={() => onOpenChange(false)}>
          {closeLabel}
        </button>
        {children}
      </div>
    ) : null,
}));

const switchState = vi.hoisted(() => ({ on: undefined as boolean | undefined }));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (original) => ({
  ...(await original<object>()),
  fetchSettings: async () => ({ features: { memoryLifecycleAdminV1Enabled: switchState.on } }),
}));

let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  switchState.on = undefined;
  vi.resetAllMocks();
  api.fetchTrustedMemoryLearnings.mockResolvedValue({ items: [] });
  window.history.replaceState(null, "", "/library/memory?shell=cockpit");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <LibraryMemoryWorkspace workspaceId="one" citadelId="personal" />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
}
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label);

it("leads an empty memory directory with one empty state and no filters, bulk actions or paging (VR-02)", async () => {
  api.load.mockResolvedValue({ items: [], coverage: "0 matching records" });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("No active memory items"));
  expect(container.textContent).not.toContain("Saved workspace lessons");
  expect(container.querySelector("h1")?.textContent).toBe("Memory");
  expect(container.querySelector('input[type="search"], input:not([type])')).toBeNull();
  expect(container.textContent).not.toContain("bulk actions");
  expect(button("Previous memory page")).toBeUndefined();
  expect(container.querySelector("form")).toBeNull();
  expect(container.textContent).not.toContain("0 matching records");
  expect(button("Refresh memory directory")).toBeDefined();
  expect(container.textContent).toContain("proposals");
  await act(async () => button("Show all statuses")!.click());
  await vi.waitFor(() => expect(api.load).toHaveBeenLastCalledWith(expect.objectContaining({ status: "all" })));
  expect(container.querySelector("form")).not.toBeNull();
});

it("shows a trusted lesson in Library when the memory items page is empty", async () => {
  const lesson: MemoryLearningRecord = {
    learningId: "saved-candidate",
    workspaceId: "one",
    key: "beta-project-name",
    type: "repo_fact",
    insight: "The beta test project is named Cedar Lantern.",
    confidence: 1,
    status: "trusted",
    sourceRefs: [],
    fileRefs: [],
    authority: "trusted_lifecycle",
    createdAt: "2026-11-20T20:00:00Z",
    updatedAt: "2026-11-20T20:00:00Z",
  };
  api.load.mockResolvedValue({ items: [], coverage: "0 matching records" });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("No active memory items"));
  api.fetchTrustedMemoryLearnings.mockResolvedValue({
    items: [
      lesson,
      { ...lesson, learningId: "outside-workspace", workspaceId: "another", insight: "Other workspace lesson" },
      { ...lesson, learningId: "old-version", status: "superseded", insight: "Superseded lesson" },
    ],
  });
  // A confirmed promotion invalidates this prefix even though /memory/items is still empty.
  await act(async () => client.invalidateQueries({ queryKey: ["library", "memory", "one"] }));
  await vi.waitFor(() => expect(container.textContent).toContain(lesson.insight));
  expect(api.fetchTrustedMemoryLearnings).toHaveBeenLastCalledWith("one");
  expect([...container.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "Saved workspace lessons",
    "Memory items",
  ]);
  expect(container.textContent).toContain("No active memory items.");
  expect(container.textContent).not.toContain("Other workspace lesson");
  expect(container.textContent).not.toContain("Superseded lesson");
  expect(button("Edit")).toBeDefined();
  expect(button("Forget")).toBeDefined();
  expect(container.textContent).toContain("Editing or forgetting a memory item asks for approval first");
  expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  await act(async () => button("Show all statuses")!.click());
  await vi.waitFor(() => expect(api.load).toHaveBeenLastCalledWith(expect.objectContaining({ status: "all" })));
  expect(container.textContent).toContain(lesson.insight);
});

it("reports a failed saved lesson read separately from an empty memory item list", async () => {
  api.load.mockResolvedValue({ items: [], coverage: "0 matching records" });
  api.fetchTrustedMemoryLearnings.mockRejectedValue(new Error("Gateway unavailable"));
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Couldn’t read saved lessons."));
  expect(container.textContent).toContain("No active memory items");
});

it.each([undefined, "next"])("discloses withheld records on an otherwise empty first page (%s)", async (nextCursor) => {
  const { loadLibraryResources } = await vi.importActual<typeof import("./library-resources")>("./library-resources");
  api.load.mockImplementation(loadLibraryResources);
  const withheld = {
    itemId: "withheld",
    title: "Withheld record title",
    content: "Withheld record content",
    namespace: "facts",
    workspaceId: "one",
    metadata: { workspaceId: "another" },
    status: "active",
    lifecycleState: "active",
  };
  api.fetchMemoryItems.mockResolvedValueOnce({ items: [withheld], total: nextCursor ? 2 : 1, nextCursor });
  api.fetchMemoryItems.mockResolvedValueOnce({
    items: [{ ...withheld, itemId: "visible", title: "Visible next page memory", metadata: {} }],
    total: 2,
  });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Some inconsistent scope records were withheld."));
  expect(container.textContent).not.toContain("No active memory items");
  expect(container.textContent).not.toContain("Withheld record title");
  expect(container.textContent).not.toContain("Withheld record content");
  const next = button("Next memory page");
  if (nextCursor) {
    expect(next?.disabled).toBe(false);
    await act(async () => next?.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Visible next page memory"));
  } else {
    expect(next).toBeUndefined();
  }
});

it("filters status and namespace on the server and opens an item in a closable sheet (LB-12)", async () => {
  const memory = (itemId: string, namespace: string) => ({
    kind: "memory",
    item: {
      itemId,
      title: `Memory ${itemId}`,
      namespace,
      workspaceId: "one",
      metadata: {},
      lifecycleState: "active",
      status: "active",
    },
  });
  api.load.mockResolvedValue({ items: [memory("a", "facts"), memory("b", "custom_ns")], coverage: "2 records" });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Memory a"));
  expect(container.textContent).not.toContain("on this page");
  const labelled = (label: string) =>
    document.getElementById(
      [...container.querySelectorAll("label")].find((item) => item.textContent === label)!.htmlFor,
    ) as HTMLSelectElement;
  const namespace = labelled("Memory namespace");
  expect([...namespace.options].map((option) => option.value)).toEqual(
    expect.arrayContaining(["", "facts", "custom_ns"]),
  );
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(namespace, "facts");
    namespace.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() =>
    expect(api.load).toHaveBeenLastCalledWith(expect.objectContaining({ namespace: "facts", status: "active" })),
  );
  await vi.waitFor(() => expect(button("Open Memory a")).toBeDefined());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => button("Open Memory a")!.click());
  await vi.waitFor(() => expect(container.querySelector('[role="dialog"]')?.textContent).toContain("editor a"));
  expect(window.location.search).toContain("itemId=a");
  await act(async () => button("Close memory item")!.click());
  await vi.waitFor(() => expect(container.querySelector('[role="dialog"]')).toBeNull());
  expect(window.location.search).not.toContain("itemId");
});

it("says memory administration is turned off and links to its switch when the Gateway refuses the list for that reason", async () => {
  api.load.mockRejectedValue(
    new ApiRequestError("off", {
      kind: "http",
      method: "GET",
      path: "/api/v1/memory/items",
      status: 409,
      body: { code: "FEATURE_DISABLED", details: { flag: "memoryLifecycleAdminV1Enabled" } },
    }),
  );
  await render();
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Memory administration is turned off on this installation."),
  );
  expect(container.textContent).not.toContain("This feature is turned off for this installation.");
  const link = [...container.querySelectorAll("a")].find(
    (entry) => entry.textContent === "Turn it on in Settings › Advanced",
  );
  expect(new URL(link!.getAttribute("href")!, "http://cockpit.invalid").hash).toBe(
    "#feature-switch-memory-administration",
  );
});

it("keeps the plain error for a refusal that names no listed switch", async () => {
  api.load.mockRejectedValue(new Error("Gateway exploded"));
  await render();
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
  expect(container.textContent).not.toContain("Turn it on in Settings › Advanced");
});

it("reads the directory again, without a reload, once memory administration is turned on", async () => {
  const off = new ApiRequestError("off", {
    kind: "http",
    method: "GET",
    path: "/api/v1/memory/items",
    status: 409,
    body: { code: "FEATURE_DISABLED", details: { flag: "memoryLifecycleAdminV1Enabled" } },
  });
  api.load.mockImplementation(async () => {
    if (switchState.on !== true) throw off;
    return { items: [], coverage: "0 matching records" };
  });
  switchState.on = false;
  await render();
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Memory administration is turned off on this installation."),
  );
  const readsWhileOff = api.load.mock.calls.length;
  switchState.on = true;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["system", "settings-feature-switches"] });
  });
  await vi.waitFor(() => expect(container.textContent).toContain("No active memory items"));
  expect(api.load.mock.calls.length).toBeGreaterThan(readsWhileOff);
  expect(container.textContent).not.toContain("turned off on this installation");
});

it("filters memory as you type, after a short pause, with no apply button", async () => {
  api.load.mockResolvedValue({ items: [], coverage: "0 matching records", total: 0 });
  await render();
  await vi.waitFor(() => expect(button("Show all statuses")).toBeDefined());
  await act(async () => button("Show all statuses")!.click());
  await vi.waitFor(() => expect(container.querySelector("form input")).not.toBeNull());
  vi.useFakeTimers();
  try {
    const search = container.querySelector<HTMLInputElement>("form input")!;
    api.load.mockClear();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "alpha");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(api.load).not.toHaveBeenCalledWith(expect.objectContaining({ query: "alpha" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2);
    });
    expect(api.load.mock.calls.filter(([input]) => input.query === "alpha")).toHaveLength(1);
    expect(button("Apply memory filter")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes lessons and proposals with the memory directory, including when their sections are hidden", async () => {
  api.load.mockResolvedValue({ items: [], coverage: "0 matching records" });
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("No active memory items"));
  const lessonReads = api.fetchTrustedMemoryLearnings.mock.calls.length;
  const invalidate = vi.spyOn(client, "invalidateQueries");
  await act(async () => button("Refresh memory directory")!.click());
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["library", "memory-proposals", "one"] });
  expect(api.fetchTrustedMemoryLearnings).toHaveBeenCalledTimes(lessonReads + 1);
});
