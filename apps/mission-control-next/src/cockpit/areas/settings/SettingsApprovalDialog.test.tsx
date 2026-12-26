// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest } from "@goatcitadel/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fetchApproval = vi.hoisted(() => vi.fn());
const decisionBar = vi.hoisted(() => vi.fn());
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({ fetchApproval }));
vi.mock("../../../features/native-routes/projects/use-project-access", () => ({
  useProjectAccess: () => ({ identity: "access-1" }),
}));
vi.mock("../inbox/ApprovalReviewSummary", () => ({
  ApprovalReviewSummary: () => <p>Full review evidence</p>,
}));
vi.mock("../inbox/ApprovalDecisionBar", () => ({
  ApprovalDecisionBar: (props: { reviewedInPlace?: boolean; compact?: boolean; onResolved: (m: string) => void }) => {
    decisionBar(props);
    return (
      <button type="button" onClick={() => props.onResolved("Approved.")}>
        Approve once
      </button>
    );
  },
}));

import { isApprovalHandledInPlace } from "../../data/approvals-handled-in-place";
import {
  __resetSettingsApprovalDialogsForTests,
  reopenSettingsApproval,
  SettingsApprovalDialog,
} from "./SettingsApprovalDialog";

const approval: ApprovalRequest = {
  approvalId: "approval-1",
  kind: "change_plan_effect",
  riskLevel: "danger",
  status: "pending",
  payload: {},
  preview: {
    title: "Change the network allowlist",
    summary: "Replace the network allowlist with 23 reviewed entries.",
    impact: "Provider and tool egress is recalculated from the exact reviewed list.",
  },
  createdAt: "2026-10-28T00:00:00Z",
  explanationStatus: "not_requested",
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
const dialog = () => document.body.querySelector('[role="dialog"]');

type DialogProps = Partial<Parameters<typeof SettingsApprovalDialog>[0]>;

async function render(onResolved = vi.fn(), props: DialogProps = {}) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SettingsApprovalDialog approvalId="approval-1" onResolved={onResolved} {...props} />
      </QueryClientProvider>,
    ),
  );
  // The approval read settles through the query cache over a few ticks.
  for (let tick = 0; tick < 5; tick += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  return onResolved;
}

beforeEach(() => {
  __resetSettingsApprovalDialogsForTests();
  fetchApproval.mockReset().mockResolvedValue(approval);
  decisionBar.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

it("opens the approval where the change was saved, with the review collapsed and a one-click Approve", async () => {
  await render();
  expect(dialog()?.textContent).toContain("Change the network allowlist");
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Provider and tool egress is recalculated"));
  const details = dialog()!.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe("Show details");
  expect(decisionBar).toHaveBeenLastCalledWith(expect.objectContaining({ reviewedInPlace: true, compact: true }));
});

it("closes and settles the change after one Approve click", async () => {
  const onResolved = await render();
  await act(async () => button("Approve once")!.click());
  expect(onResolved).toHaveBeenCalledTimes(1);
  expect(dialog()).toBeNull();
});

it("holds back the Inbox toast only while it is open on a loaded, pending approval", async () => {
  let loaded!: (value: ApprovalRequest) => void;
  fetchApproval.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        loaded = resolve;
      }),
  );
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SettingsApprovalDialog approvalId="approval-1" onResolved={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  expect(isApprovalHandledInPlace("approval-1")).toBe(false);
  await act(async () => loaded(approval));
  for (let tick = 0; tick < 5; tick += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  expect(dialog()).not.toBeNull();
  expect(isApprovalHandledInPlace("approval-1")).toBe(true);
  // Closed (its button may be off screen), the dialog no longer holds the toast back.
  await act(async () => document.body.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
  expect(dialog()).toBeNull();
  expect(isApprovalHandledInPlace("approval-1")).toBe(false);
  await act(async () => button("Review approval")!.click());
  expect(isApprovalHandledInPlace("approval-1")).toBe(true);
  act(() => root.unmount());
  expect(isApprovalHandledInPlace("approval-1")).toBe(false);
  root = createRoot(container);
  fetchApproval.mockReset().mockRejectedValue(new Error("offline"));
  client.clear();
  await render();
  expect(isApprovalHandledInPlace("approval-1")).toBe(false);
});

it("does not reopen an approval the operator closed, but keeps a way back to it", async () => {
  await render();
  await act(async () => document.body.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
  expect(dialog()).toBeNull();
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(dialog()).toBeNull();
  await act(async () => button("Review approval")!.click());
  expect(dialog()).not.toBeNull();
});

it("offers nothing to approve once the approval is no longer pending", async () => {
  fetchApproval.mockResolvedValue({ ...approval, status: "approved" });
  await render();
  expect(dialog()).toBeNull();
  expect(button("Review approval")).toBeUndefined();
});

/** Every option object `fetchApproval` was read with. */
const readOptions = () => fetchApproval.mock.calls.map(([, options]) => (options ?? {}) as Record<string, unknown>);

it("leaves Settings approvals scoped to their workspace", async () => {
  const onResolved = await render();
  expect(fetchApproval).toHaveBeenCalledWith("approval-1", { workspaceId: "default", signal: expect.any(AbortSignal) });
  expect(decisionBar).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: "default" }));
  await act(async () => button("Approve once")!.click());
  // The status after the decision is read in the same workspace.
  expect(readOptions().every((options) => options.workspaceId === "default")).toBe(true);
  expect(onResolved).toHaveBeenCalledTimes(1);

  // Settings keeps its own words: the title for a change without one, and how to recover from a failed read.
  act(() => root.unmount());
  root = createRoot(container);
  __resetSettingsApprovalDialogsForTests();
  client.clear();
  fetchApproval.mockResolvedValue({ ...approval, approvalId: "approval-1", preview: {} });
  await render();
  expect(dialog()?.textContent).toContain("Approve this Settings change?");
  act(() => root.unmount());
  root = createRoot(container);
  client.clear();
  fetchApproval.mockRejectedValue(new Error("offline"));
  await render();
  expect(container.textContent).toBe(
    "The approval for this change could not be loaded. Use Refresh change status, or decide it in Inbox.",
  );
});

it("reads a skill approval without a workspace and approves it in one click", async () => {
  fetchApproval.mockResolvedValue({ ...approval, kind: "skill.lifecycle", preview: {} });
  const onResolved = await render(vi.fn(), {
    workspaceId: null,
    title: "Approve this skill change?",
    loadFailureHint: "Reload to try again.",
  });
  // A skill approval belongs to no workspace, so a read scoped to one would find nothing.
  expect(fetchApproval).toHaveBeenCalledWith("approval-1", { signal: expect.any(AbortSignal) });
  expect(dialog()?.textContent).toContain("Approve this skill change?");
  expect(decisionBar).toHaveBeenLastCalledWith(
    expect.objectContaining({ workspaceId: null, reviewedInPlace: true, compact: true }),
  );

  await act(async () => button("Approve once")!.click());
  expect(onResolved).toHaveBeenCalledTimes(1);
  expect(dialog()).toBeNull();
  // Every read, the one after the decision included, was without a workspace.
  expect(fetchApproval.mock.calls.length).toBeGreaterThan(1);
  expect(readOptions().every((options) => !("workspaceId" in options))).toBe(true);
});

it("says how to recover when a skill approval can't be read", async () => {
  fetchApproval.mockRejectedValue(new Error("offline"));
  await render(vi.fn(), { workspaceId: null, loadFailureHint: "Reload to try again." });
  expect(container.textContent).toBe("The approval for this change could not be loaded. Reload to try again.");
});

it("names what the approval is for under its title, never over the approval's own words", async () => {
  fetchApproval.mockResolvedValue({ ...approval, preview: { title: "Approve skill state change" } });
  await render(vi.fn(), { workspaceId: null, summary: "Turn Planner on" });
  expect(dialog()?.querySelector("h2")?.textContent).toBe("Approve skill state change");
  expect(dialog()?.textContent).toContain("Turn Planner on");

  // An approval that carries its own summary keeps it: the owner's line is only a stand-in.
  act(() => root.unmount());
  root = createRoot(container);
  __resetSettingsApprovalDialogsForTests();
  client.clear();
  fetchApproval.mockResolvedValue(approval);
  await render(vi.fn(), { summary: "Turn Planner on" });
  expect(dialog()?.textContent).toContain("Replace the network allowlist with 23 reviewed entries.");
  expect(dialog()?.textContent).not.toContain("Turn Planner on");
});

it("reopens an approval it already offered when asked, mounted or not", async () => {
  await render(vi.fn(), { reviewLabel: "Review the change" });
  await act(async () => document.body.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
  expect(dialog()).toBeNull();
  // Its own button, under the owner's label, opens it again.
  expect(button("Review approval")).toBeUndefined();
  await act(async () => button("Review the change")!.click());
  expect(dialog()).not.toBeNull();
  await act(async () => document.body.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());

  // Asked from elsewhere while it is on screen, it opens.
  await act(async () => reopenSettingsApproval("approval-1"));
  expect(dialog()).not.toBeNull();
  await act(async () => document.body.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());

  // Asked before it mounts, it opens when it mounts, once.
  act(() => root.unmount());
  root = createRoot(container);
  reopenSettingsApproval("approval-1");
  await render();
  expect(dialog()).not.toBeNull();
  await act(async () => document.body.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(dialog()).toBeNull();
});

it("marks the decision bar as an install-wide Settings approval only when the owner says so", async () => {
  await render();
  expect(decisionBar).toHaveBeenLastCalledWith(expect.objectContaining({ installationSetting: false }));
  act(() => root.unmount());
  root = createRoot(container);
  __resetSettingsApprovalDialogsForTests();
  decisionBar.mockReset();
  await render(vi.fn(), { installationSetting: true });
  expect(decisionBar).toHaveBeenLastCalledWith(expect.objectContaining({ installationSetting: true }));
});

it("hands focus back to the setting after the approval is decided (U-GL-047)", async () => {
  const section = (saveDisabled: boolean, withDialog: boolean) => (
    <QueryClientProvider client={client}>
      <section>
        <input type="checkbox" aria-label="Show model reasoning in Chat" />
        <button type="button" disabled={saveDisabled}>
          Save setting
        </button>
        {withDialog ? <SettingsApprovalDialog approvalId="approval-1" onResolved={vi.fn()} /> : null}
      </section>
    </QueryClientProvider>
  );
  await act(async () => root.render(section(false, false)));
  button("Save setting")!.focus();
  await act(async () => root.render(section(false, true)));
  for (let tick = 0; tick < 5; tick += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  expect(dialog()).not.toBeNull();
  await act(async () => root.render(section(true, true)));
  await act(async () => button("Approve once")!.click());
  // Focus returns after the dialog closes, over several renders: wait for it instead of a fixed delay.
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Show model reasoning in Chat");
    },
    { timeout: 3000 },
  );
});

const withSetting = (dialog: boolean, saveDisabled = false) => (
  <QueryClientProvider client={client}>
    <section>
      <input type="checkbox" aria-label="Show model reasoning in Chat" />
      <input aria-label="Elsewhere" />
      <button type="button" disabled={saveDisabled}>
        Save setting
      </button>
      {dialog ? <SettingsApprovalDialog approvalId="approval-1" onResolved={vi.fn()} /> : null}
    </section>
  </QueryClientProvider>
);
const settle = async (ms: number) => {
  for (let tick = 0; tick < 5; tick += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
};

it("restores focus when the dialog unmounts after a decision", async () => {
  await act(async () => root.render(withSetting(false)));
  button("Save setting")!.focus();
  await act(async () => root.render(withSetting(true)));
  await settle(0);
  expect(dialog()).not.toBeNull();
  // The owner drops the dialog from its own onResolved, so it is gone before the decision settles.
  await act(async () => {
    button("Approve once")!.click();
    // The setting saved and its button is off until the next change: the opener cannot take focus back.
    root.render(withSetting(false, true));
  });
  await settle(15);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Show model reasoning in Chat");
});

it("goes back to the setting when saving had already dropped focus", async () => {
  await act(async () => root.render(withSetting(false)));
  // Save switches itself off while it saves, and the browser drops focus from a control that is off.
  expect(document.activeElement).toBe(document.body);
  await act(async () => root.render(withSetting(true, true)));
  await settle(0);
  expect(dialog()).not.toBeNull();
  await act(async () => {
    button("Approve once")!.click();
    root.render(withSetting(false, true));
  });
  await settle(15);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Show model reasoning in Chat");
});

it("does not take focus from an element the operator moved to", async () => {
  await act(async () => root.render(withSetting(false)));
  document.querySelector<HTMLInputElement>('[aria-label="Show model reasoning in Chat"]')!.focus();
  await act(async () => root.render(withSetting(true)));
  await settle(0);
  await act(async () => {
    button("Approve once")!.click();
    root.render(withSetting(false));
  });
  // The dialog's own scope has handed focus back by now; the operator then moves on before the restore runs.
  await settle(0);
  document.querySelector<HTMLInputElement>('[aria-label="Elsewhere"]')!.focus();
  await settle(15);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Elsewhere");
});
