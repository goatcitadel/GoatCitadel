import { __resetApprovalOperationAttemptsForTests } from "../inbox/approval-operation-attempts";
import { __resetSessionViewStateForTests } from "../../../hooks/use-session-view-state";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalReplaySnapshot, ApprovalRequest, MemoryItemRecord } from "@goatcitadel/contracts";
import {
  fetchMemoryItems,
  fetchMemoryItemHistory,
  patchMemoryItem,
  forgetMemoryItem,
} from "@goatcitadel/mission-control-shared/api/memory";
import { fetchSettings } from "@goatcitadel/mission-control-shared/api/settings";
import { fetchApproval, fetchApprovalReplay } from "@goatcitadel/mission-control-shared/api/approvals";
import { resolveApproval } from "@goatcitadel/mission-control-shared/api/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifyGatewayAccessChanged } from "@goatcitadel/mission-control-shared/api/access-scope";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { LibraryMemoryEditor } from "./LibraryMemoryEditor";
import { __resetInboxApprovalAttemptsForTests } from "../inbox/inbox-approval-attempts";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ resolveApproval: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/memory", () => ({
  fetchMemoryItems: vi.fn(),
  fetchMemoryItemHistory: vi.fn(),
  patchMemoryItem: vi.fn(),
  forgetMemoryItem: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/settings", () => ({ fetchSettings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [] })),
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: vi.fn(),
  fetchApprovalReplay: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "one" }),
}));
const item: MemoryItemRecord = {
  itemId: "m-a",
  workspaceId: "one",
  title: "A memory",
  content: "Original",
  metadata: {},
  namespace: "workspace",
  pinned: false,
  status: "active",
  lifecycleState: "active",
  createdAt: "2026-10-01",
  updatedAt: "2026-10-01",
};
const pendingApproval = {
  approvalId: "approval-a",
  status: "pending",
  kind: "memory.lifecycle" as const,
  action: "item_updated" as const,
  subjectKind: "memory_item" as const,
  subjectId: "m-a",
  workspaceId: "one",
  requestSha256: "a",
  expectedStateSha256: "b",
  createdAt: "now",
  replayed: false,
  itemIds: ["m-a"],
};
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetApprovalOperationAttemptsForTests();
  __resetSessionViewStateForTests();
  __resetSessionDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(fetchMemoryItems).mockResolvedValue({ items: [item], total: 1, snapshotAt: "now" });
  vi.mocked(fetchSettings).mockResolvedValue({ features: { memoryLifecycleAdminV1Enabled: true } } as Awaited<
    ReturnType<typeof fetchSettings>
  >);
  vi.mocked(fetchApproval).mockRejectedValue(new Error("Approval unavailable"));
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
        <LibraryMemoryEditor itemId="m-a" workspaceId="one" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
  // The settings query starts only once the editor mounts, so isFetching() can read 0 before it
  // runs; wait until the administration state has settled before tests inspect or click.
  await vi.waitFor(() => expect(container.textContent).not.toContain("Checking memory administration settings"));
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
}
// Wait until the control exists and is enabled. The editor disables its action buttons
// while settings or the canonical item are fetching; clicking a disabled button is a no-op,
// so a click that landed mid-fetch silently skipped opening the review dialog (CI flake).
async function click(name: string, { expectDisabled = false }: { expectDisabled?: boolean } = {}) {
  const button = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => !node.closest('[aria-hidden="true"]') && (node.getAttribute("aria-label") ?? node.textContent) === name,
    );
    expect(found, `button "${name}"`).toBeTruthy();
    expect(found!.disabled, `button "${name}" disabled state`).toBe(expectDisabled);
    return found!;
  });
  await act(async () => button.click());
}
it("inspects the exact selected canonical memory among same-title records without requesting a write", async () => {
  vi.mocked(fetchMemoryItems).mockResolvedValue({
    items: [{ ...item, itemId: "foreign-id", title: item.title, content: "Other same-title memory" }, item],
    total: 2,
    snapshotAt: "now",
  });
  await render();
  expect(container.querySelector("textarea")?.value).toBe(item.content);
  expect(fetchMemoryItems).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "one" }));
  expect(patchMemoryItem).not.toHaveBeenCalled();
  expect(forgetMemoryItem).not.toHaveBeenCalled();
  expect(resolveApproval).not.toHaveBeenCalled();
  expect(document.querySelector('[aria-label="Request memory changes"]')).toBeNull();
});

it("refuses a selected memory naming a foreign workspace without exposing an editable substitute or writing", async () => {
  vi.mocked(fetchMemoryItems).mockResolvedValue({
    items: [{ ...item, workspaceId: "foreign" }],
    total: 1,
    snapshotAt: "now",
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryMemoryEditor itemId="m-a" workspaceId="one" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Changes are locked."));
  expect(container.querySelector("textarea")).toBeNull();
  expect(patchMemoryItem).not.toHaveBeenCalled();
  expect(forgetMemoryItem).not.toHaveBeenCalled();
  expect(resolveApproval).not.toHaveBeenCalled();
});

it("treats a 202 memory request as pending, retains the draft and persists the receipt in its real portal", async () => {
  vi.mocked(fetchApprovalReplay).mockResolvedValue(replay("pending"));
  vi.mocked(fetchMemoryItemHistory).mockResolvedValue({ items: [] });
  vi.mocked(patchMemoryItem).mockResolvedValue({ pendingApproval });
  await render();
  const input = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "My retained memory");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((n) => n.textContent === "Request edit approval")!
      .className,
  ).toContain("bg-accent");
  await click("Request edit approval");
  expect(document.querySelector('[aria-label="Proposed memory changes"]')?.textContent).toContain("My retained memory");
  expect(document.querySelector('[aria-label="Proposed memory changes"]')?.textContent).toContain(
    "Requested pinned state: unpinned",
  );
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library", "memory-item"] });
  });
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("No memory change is confirmed yet"),
  );
  expect(patchMemoryItem).toHaveBeenCalledExactlyOnceWith("m-a", {
    title: "A memory",
    content: "My retained memory",
    pinned: false,
  });
  await click("Close dialog");
  expect(container.querySelector("textarea")?.value).toBe("My retained memory");
});
it("requests an edit once with one click and opens the requested change", async () => {
  vi.mocked(patchMemoryItem).mockResolvedValue({ pendingApproval });
  await render();
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent === "Request edit approval",
  )!;
  await act(async () => {
    button.click();
    button.click();
  });
  const dialog = () => document.querySelector('[role="dialog"]')!;
  await vi.waitFor(() => expect(dialog().textContent).toContain("Memory change requested"));
  expect(dialog().textContent).toContain("Nothing changes until it is approved.");
  const names = [...dialog().querySelectorAll("button")].map((node) => node.textContent);
  expect(names).not.toContain("Review memory changes");
  expect(names.filter((name) => name === "Request edit approval")).toHaveLength(0);
  expect(patchMemoryItem).toHaveBeenCalledTimes(1);
});
it("closes the dialog when no request was made because access changed during the read", async () => {
  await render();
  let finish!: () => void;
  vi.mocked(fetchMemoryItems).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ items: [item], total: 1, snapshotAt: "now" });
      }),
  );
  await click("Request edit approval");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Memory change requested");
  await act(async () => {
    notifyGatewayAccessChanged(false);
    finish();
  });
  await vi.waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(patchMemoryItem).not.toHaveBeenCalled();
});
it("withholds stale writes and keeps the error through settled canonical refresh", async () => {
  await render();
  vi.mocked(fetchMemoryItems).mockResolvedValue({
    items: [{ ...item, content: "Changed", updatedAt: "2026-10-02" }],
    total: 1,
    snapshotAt: "now",
  });
  await click("Request edit approval");
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library", "memory-item"] });
  });
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("changed during review");
  expect(patchMemoryItem).not.toHaveBeenCalled();
});
it("governs forget and reads bounded history separately from item content", async () => {
  vi.mocked(forgetMemoryItem).mockResolvedValue({ pendingApproval: { ...pendingApproval, action: "items_forgotten" } });
  vi.mocked(fetchMemoryItemHistory).mockResolvedValue({
    items: [
      { changeId: "h1", itemId: "m-a", changeType: "created", actorId: "operator", createdAt: "now", payload: {} },
    ],
  });
  await render();
  await click("Memory history");
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory history"] h3')?.textContent).toBe("Created"),
  );
  const named = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === name)!;
  expect(named("Request forget approval").className).toContain("border-status-failed");
  await click("Request forget approval");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Forget requested");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Nothing changes until it is approved.");
  expect(document.body.textContent).toContain("A forgotten item can't be restored from the cockpit.");
  expect(forgetMemoryItem).toHaveBeenCalledExactlyOnceWith("m-a");
  expect(patchMemoryItem).not.toHaveBeenCalled();
});
it("describes the item with plain status, namespace and scope words, keeping identifiers out of view", async () => {
  vi.mocked(fetchMemoryItems).mockResolvedValue({
    items: [{ ...item, namespace: "user_prefs" }],
    total: 1,
    snapshotAt: "now",
  });
  await render();
  expect(container.textContent).toContain("Active · User preferences · This workspace");
  expect(container.textContent).not.toContain("user_prefs");
  expect(container.textContent).not.toContain("m-a");
});
it("says why the item was remembered and links the conversation without showing its id", async () => {
  vi.mocked(fetchMemoryItems).mockResolvedValue({
    items: [{ ...item, metadata: { sourceSessionId: "s-1", source: "approved_memory_lifecycle" } }],
    total: 1,
    snapshotAt: "now",
  });
  await render();
  const details = [...container.querySelectorAll("details")].find((node) =>
    node.textContent?.includes("Memory provenance"),
  )!;
  expect(details.open).toBe(true);
  expect(details.textContent).toContain("Remembered from a conversation.");
  expect(details.textContent).toContain("Saved through a change you approved.");
  const link = [...details.querySelectorAll("a")].find((node) => node.textContent === "Open conversation");
  expect(link?.getAttribute("href")).toMatch(/\?sessionId=s-1(&|$)/u);
  expect(details.textContent).not.toContain("s-1");
});
it("keeps global memory read-only here because the Gateway only mutates exact workspace-owned items", async () => {
  const { workspaceId: _owned, ...global } = item;
  vi.mocked(fetchMemoryItems).mockResolvedValue({ items: [global as MemoryItemRecord], total: 1, snapshotAt: "now" });
  await render();
  expect(container.textContent).toContain("Global memory is read-only here.");
  expect(container.textContent).toContain("Shared across workspaces");
  const button = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === name)!;
  expect(button("Request edit approval").disabled).toBe(true);
  expect(button("Request forget approval").disabled).toBe(true);
  expect(button("Memory history").disabled).toBe(false);
});
it("keeps administration disabled when the feature flag is false", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: { memoryLifecycleAdminV1Enabled: false } } as Awaited<
    ReturnType<typeof fetchSettings>
  >);
  await render();
  expect(container.textContent).toContain("Memory administration is turned off on this installation.");
  const turnOn = [...container.querySelectorAll("a")].find(
    (node) => node.textContent === "Turn it on in Settings › Advanced",
  );
  expect(new URL(turnOn!.getAttribute("href")!, "http://cockpit.invalid").hash).toBe(
    "#feature-switch-memory-administration",
  );
  await click("Request forget approval", { expectDisabled: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(forgetMemoryItem).not.toHaveBeenCalled();
});
it("does not claim administration is turned off when the switch was not reported", async () => {
  vi.mocked(fetchSettings).mockResolvedValue({ features: {} } as Awaited<ReturnType<typeof fetchSettings>>);
  await render();
  expect(container.textContent).toContain("Memory administration is disabled. Changes remain locked.");
  expect(container.textContent).not.toContain("turned off");
  expect(
    [...container.querySelectorAll("a")].some((node) => node.textContent === "Turn it on in Settings › Advanced"),
  ).toBe(false);
});

const canonicalApproval: ApprovalRequest = {
  approvalId: "approval-a",
  kind: "memory.lifecycle",
  riskLevel: "danger",
  status: "pending",
  payload: { memoryLifecycle: { ...pendingApproval } },
  linkage: { workspaceId: "one" },
  preview: { target: "A memory", requestedContent: "Original" },
  createdAt: "now",
  explanationStatus: "pending",
};
function replay(
  status: ApprovalRequest["status"],
  effectStatus?: "completed" | "failed" | "running",
): ApprovalReplaySnapshot {
  return {
    approval: { ...canonicalApproval, payload: structuredClone(canonicalApproval.payload), status },
    events: [],
    effects: effectStatus
      ? [
          {
            effectId: "effect-a",
            approvalId: "approval-a",
            effectKind: "memory_lifecycle_apply",
            targetKind: "memory_record",
            targetId: "m-a",
            idempotencyKey: "effect-a",
            status: effectStatus,
            payload: {},
            result: {},
            attemptCount: 1,
            version: 1,
            createdAt: "now",
            updatedAt: "now",
          },
        ]
      : [],
  };
}
function historyReceipt(action: "save" | "forget", hash = "a") {
  vi.mocked(fetchMemoryItemHistory).mockResolvedValue({
    items: [
      {
        changeId: "h1",
        itemId: "m-a",
        changeType: action === "forget" ? "forgotten" : "updated",
        createdAt: "later",
        payload: {
          approvalId: "approval-a",
          requestSha256: hash,
          expectedStateSha256: "b",
          operationKind: action === "forget" ? "approved_forget" : "approved_patch",
        },
      },
    ],
  });
}
async function requestReview(action: "save" | "forget" = "save") {
  vi.mocked(fetchApproval).mockResolvedValue(canonicalApproval);
  const initial = replay("pending");
  if (action === "forget")
    (initial.approval.payload.memoryLifecycle as Record<string, unknown>).action = "items_forgotten";
  vi.mocked(fetchApprovalReplay).mockResolvedValue(initial);
  vi.mocked(fetchMemoryItemHistory).mockResolvedValue({ items: [] });
  vi.mocked(patchMemoryItem).mockResolvedValue({ pendingApproval });
  vi.mocked(forgetMemoryItem).mockResolvedValue({ pendingApproval: { ...pendingApproval, action: "items_forgotten" } });
  await render();
  await click(action === "save" ? "Request edit approval" : "Request forget approval");
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "Approval requested.",
    ),
  );
  await vi.waitFor(() =>
    expect(
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (value) => value.textContent === "Refresh approval and record",
      )?.disabled,
    ).toBe(false),
  );
}
it.each(["save", "forget"] as const)(
  "replaces the initial %s request with canonical effect and bound item/history readback",
  async (action) => {
    await requestReview(action);
    const settled = replay("approved", "completed");
    if (action === "forget")
      (settled.approval.payload.memoryLifecycle as Record<string, unknown>).action = "items_forgotten";
    vi.mocked(fetchApproval).mockResolvedValue(settled.approval);
    vi.mocked(fetchApprovalReplay).mockResolvedValue(settled);
    historyReceipt(action);
    vi.mocked(fetchMemoryItems).mockResolvedValue({
      items: [{ ...item, status: action === "forget" ? "forgotten" : "active", updatedAt: "later" }],
      total: 1,
      snapshotAt: "later",
    });
    await click("Refresh approval and record");
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
        "Original memory effect completed; matching change history confirmed.",
      ),
    );
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      `Current memory record: ${action === "forget" ? "Forgotten" : "Active"}`,
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("No memory change is confirmed yet");
    expect(patchMemoryItem).toHaveBeenCalledTimes(action === "save" ? 1 : 0);
    expect(forgetMemoryItem).toHaveBeenCalledTimes(action === "forget" ? 1 : 0);
  },
);
it.each(["approved-only", "failed", "missing-history", "wrong-history"] as const)(
  "does not infer completion from matching content with %s evidence",
  async (state) => {
    await requestReview();
    const settled = replay(
      "approved",
      state === "failed" ? "failed" : state === "approved-only" ? undefined : "completed",
    );
    vi.mocked(fetchApproval).mockResolvedValue(settled.approval);
    vi.mocked(fetchApprovalReplay).mockResolvedValue(settled);
    if (state === "wrong-history") historyReceipt("save", "other-request");
    await click("Refresh approval and record");
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
        state === "failed" ? "Memory effect failed" : "not verified",
      ),
    );
    const receipt = document.querySelector('[aria-label="Memory request receipt"]');
    expect(receipt?.textContent).toContain(state === "failed" ? "Memory effect failed" : "not verified");
    expect(receipt?.textContent).not.toContain("Original memory effect completed;");
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("No memory change is confirmed yet");
  },
);

it("tracks an independent decision, running effect, completed history and later unavailable owner without stale success", async () => {
  await requestReview();
  const running = replay("approved", "running");
  vi.mocked(fetchApproval).mockResolvedValue(running.approval);
  vi.mocked(fetchApprovalReplay).mockResolvedValue(running);
  await click("Refresh approval and record");
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "Memory effect is pending",
    ),
  );
  expect(document.querySelector('[aria-label="Library approval"]')?.textContent).toContain(
    "Decision recorded: Approved",
  );
  expect(document.querySelector('[aria-label="Library approval"] [aria-label="Approval decisions"]')).toBeNull();
  vi.mocked(fetchApprovalReplay).mockResolvedValue(replay("approved", "completed"));
  historyReceipt("save");
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library"] });
  });
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "matching change history confirmed",
    ),
  );
  vi.mocked(fetchMemoryItemHistory).mockRejectedValue(new Error("History unavailable"));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library"] });
  });
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "the saved record couldn't be read",
    ),
  );
  expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).not.toContain(
    "Original memory effect completed",
  );
  expect(container.querySelector("textarea")?.value).toBe("Original");
});

it.each(["rejected", "blocked", "wrong-request", "foreign-effect"])(
  "keeps the distinct %s receipt without inferring a memory write",
  async (state) => {
    await requestReview();
    const result = replay(state === "rejected" ? "rejected" : "approved", "completed");
    historyReceipt("save");
    if (state === "blocked") result.approval.actionOutcome = "policy_blocked";
    if (state === "wrong-request")
      (result.approval.payload.memoryLifecycle as Record<string, unknown>).requestSha256 = "other-request";
    if (state === "foreign-effect") result.effects[0]!.approvalId = "other-approval";
    vi.mocked(fetchApprovalReplay).mockResolvedValue(result);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["library"] });
    });
    const text =
      state === "rejected"
        ? "Memory request denied"
        : state === "blocked"
          ? "blocked by policy"
          : state === "wrong-request"
            ? "does not match this memory request"
            : "not verified";
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(text),
    );
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).not.toContain(
      "Original memory effect completed",
    );
  },
);

it("does not replace newer canonical effect evidence with a late pending response", async () => {
  await requestReview();
  let finish!: (value: ApprovalReplaySnapshot) => void;
  vi.mocked(fetchApprovalReplay).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  act(() => {
    void client.invalidateQueries({ queryKey: ["library", "memory-receipt"] });
  });
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "Checking the saved memory request",
    ),
  );
  vi.mocked(fetchApprovalReplay).mockResolvedValue(replay("approved", "completed"));
  historyReceipt("save");
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library", "memory-receipt"] });
  });
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "matching change history confirmed",
    ),
  );
  await act(async () => finish(replay("pending")));
  expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
    "matching change history confirmed",
  );
  expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).not.toContain(
    "No memory change is confirmed yet",
  );
});

it("does not carry a late original receipt or review across a selected item change", async () => {
  await requestReview();
  let finish!: (value: ApprovalReplaySnapshot) => void;
  vi.mocked(fetchApprovalReplay).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  act(() => {
    void client.invalidateQueries({ queryKey: ["library", "memory-receipt"] });
  });
  const second = { ...item, itemId: "m-b", title: "Second memory" };
  vi.mocked(fetchMemoryItems).mockResolvedValue({ items: [item, second], total: 2, snapshotAt: "now" });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryMemoryEditor itemId="m-b" workspaceId="one" />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.textContent).toContain("Second memory"));
  await act(async () => finish(replay("approved", "completed")));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[aria-label="Memory request receipt"]')).toBeNull();
});

it("uses the real Library decision portal then replaces its pending decision receipt after effect settlement", async () => {
  __resetInboxApprovalAttemptsForTests();
  await requestReview();
  const running = replay("approved", "running");
  vi.mocked(resolveApproval).mockImplementation(async () => {
    vi.mocked(fetchApproval).mockResolvedValue(running.approval);
    vi.mocked(fetchApprovalReplay).mockResolvedValue(running);
    return { ...running, replay: running };
  });
  await click("Review danger approval");
  await click("Approve once");
  await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledExactlyOnceWith("approval-a", "approve"));
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "Memory effect is pending",
    ),
  );
  const completed = replay("approved", "completed");
  completed.approval.followUp = { status: "completed" };
  vi.mocked(fetchApproval).mockResolvedValue(completed.approval);
  vi.mocked(fetchApprovalReplay).mockResolvedValue(completed);
  historyReceipt("save");
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library"] });
  });
  await vi.waitFor(() =>
    expect(document.querySelector('[aria-label="Memory request receipt"]')?.textContent).toContain(
      "matching change history confirmed",
    ),
  );
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Follow-on settlement is pending");
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("No memory change is confirmed yet");
  expect(resolveApproval).toHaveBeenCalledOnce();
  __resetInboxApprovalAttemptsForTests();
});

function setControl(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}
const labelled = <T extends HTMLElement>(label: string) =>
  document.getElementById(
    [...container.querySelectorAll("label")].find((item) => item.textContent === label)!.htmlFor,
  ) as T;
it("captures a custom expiry duration as reviewed TTL seconds in the governed patch (LB-11)", async () => {
  vi.mocked(patchMemoryItem).mockResolvedValue({ pendingApproval });
  await render();
  await act(async () => setControl(labelled<HTMLSelectElement>("Memory expiry"), "custom"));
  await act(async () => setControl(labelled<HTMLInputElement>("Custom expiry amount"), "2"));
  expect(labelled<HTMLSelectElement>("Custom expiry unit").value).toBe("hours");
  expect(container.textContent).toContain("Expires 2 h after it is saved.");
  await click("Request edit approval");
  expect(document.querySelector('[aria-label="Proposed memory changes"]')?.textContent).toContain(
    "Requested expiry: 2 h",
  );
  expect(patchMemoryItem).toHaveBeenCalledExactlyOnceWith("m-a", {
    title: "A memory",
    content: "Original",
    pinned: false,
    ttlOverrideSeconds: 7200,
  });
});
it("offers expiry presets instead of raw seconds (LB-11)", async () => {
  await render();
  const select = labelled<HTMLSelectElement>("Memory expiry");
  expect([...select.options].map((option) => option.textContent)).toEqual([
    "Use the default expiry",
    "1 hour",
    "1 day",
    "7 days",
    "30 days",
    "Custom…",
  ]);
  expect(container.textContent).not.toContain("seconds");
  await act(async () => setControl(select, "604800"));
  await click("Request edit approval");
  expect(document.querySelector('[aria-label="Proposed memory changes"]')?.textContent).toContain(
    "Requested expiry: 7 d",
  );
});
it("withholds an out-of-range expiry before the mutation owner", async () => {
  await render();
  await act(async () => setControl(labelled<HTMLSelectElement>("Memory expiry"), "custom"));
  await act(async () => setControl(labelled<HTMLSelectElement>("Custom expiry unit"), "days"));
  await act(async () => setControl(labelled<HTMLInputElement>("Custom expiry amount"), "400"));
  expect(container.textContent).toContain("Choose an expiry between 1 minute and 365 days.");
  await click("Request edit approval");
  expect(patchMemoryItem).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Choose the default expiry or a duration between 1 minute and 365 days.");
});
it("says what a response without an approval means for each action (LB-11)", async () => {
  vi.mocked(patchMemoryItem).mockResolvedValue({ pendingApproval: null } as never);
  await render();
  await click("Request edit approval");
  expect(document.body.textContent).toContain("No approval request came back for these changes");
  expect(document.body.textContent).not.toContain("already forgotten");
  // "check Inbox" links Inbox in the same sentence (LB-N08).
  const outcome = [...document.querySelectorAll('[role="alert"]')].find((node) =>
    node.textContent?.includes("No approval request came back"),
  );
  expect(outcome?.textContent).toContain("Refresh the item and check Inbox before trying again.");
  const inbox = outcome?.querySelector("a");
  expect(inbox?.textContent).toBe("Inbox");
  expect(new URL(inbox!.href).pathname).toBe("/inbox");
});
it("summarises which fields each history event changed (LB-11)", async () => {
  vi.mocked(fetchMemoryItemHistory).mockResolvedValue({
    items: [
      {
        changeId: "c1",
        itemId: "m-a",
        changeType: "updated",
        actorId: "operator",
        createdAt: "2026-10-01T00:00:00.000Z",
        payload: { approvalId: "approval-1", fieldCodes: ["content", "title", "ttlOverrideSeconds"] },
      },
    ],
  });
  await render();
  await click("Memory history");
  await vi.waitFor(() => expect(container.textContent).toContain("Changed: content, title and expiry."));
  expect(container.textContent).toContain("Approved change");
  expect(container.textContent).toContain("does not keep earlier text");
});
