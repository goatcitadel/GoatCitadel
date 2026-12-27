// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CuratorReviewItem, OperatorInboxItem, OperatorInboxResponse } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { formatDate } from "@goatcitadel/mission-control-shared/content/format";
import { InboxImprovementProposalDetail } from "./InboxImprovementProposalDetail";
import { canDecideImprovementProposal } from "./improvement-proposal-actions";
import { queryKeys } from "../../data/query-keys";

const api = vi.hoisted(() => ({
  fetchCuratorReviewItem: vi.fn(),
  approveImprovementCandidate: vi.fn(),
  rejectImprovementCandidate: vi.fn(),
  snoozeImprovementCandidate: vi.fn(),
  validateImprovementCandidate: vi.fn(),
  fetchOperatorInbox: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/improvement", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/operator-inbox", () => ({
  fetchOperatorInbox: api.fetchOperatorInbox,
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace-a" }),
}));

const item: OperatorInboxItem = {
  id: "improvement_proposal:candidate-a",
  kind: "improvement_proposal",
  group: "proposals",
  title: "Review improvement proposal",
  summary: "Improve routing",
  createdAt: "2026-09-28T00:00:00.000Z",
  source: { workspaceId: "workspace-a", proposalId: "candidate-a" },
  href: "/system/improvement",
};
const review = {
  candidate: {
    candidateId: "candidate-a",
    workspaceId: "workspace-a",
    currentRevisionId: "revision-a",
    summary: "Improve routing",
    status: "ready_for_approval",
    updatedAt: "2026-09-28T00:00:00.000Z",
  },
  currentRevision: { candidateId: "candidate-a", revisionId: "revision-a", changeHash: "hash-a" },
  reviewPrecondition: {
    workspaceId: "workspace-a",
    expectedStatus: "ready_for_approval",
    expectedRevisionId: "revision-a",
    expectedChangeHash: "hash-a",
  },
  evidence: [],
  risk: "low",
  callableImpact: "none",
  corruptionStatus: "clean",
  actionStatuses: { validate: "ready", approve: "ready", reject: "ready", snooze: "ready" },
  disabledReasons: {},
} as unknown as CuratorReviewItem;
const unchecked = {
  ...review,
  actionStatuses: { ...review.actionStatuses, approve: "blocked" },
  disabledReasons: { approve: "Candidate must pass validation before approval." },
} as CuratorReviewItem;
const projection = { workspaceId: "workspace-a", items: [item] } as OperatorInboxResponse;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const button = (label: string) => {
  const found = [...document.body.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
};
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

it.each(["current", "legacy"])(
  "distinguishes %s static preflight from measured performance evaluation",
  async (kind) => {
    api.fetchCuratorReviewItem.mockResolvedValue({
      ...review,
      latestEvaluation: {
        status: "passed",
        evaluatorKind: kind === "current" ? "static_preflight" : "prompt_lab_regression",
        evaluatorVersion: kind === "legacy" ? "improvement-ledger-v1.1.1" : "improvement-static-preflight-v1",
      },
    });
    await render();
    expect(container.textContent).toContain("Scope and version check · Passed");
    expect(container.textContent).toContain("Task performance still needs testing");
  },
);

beforeEach(() => {
  api.fetchCuratorReviewItem.mockReset().mockResolvedValue(review);
  api.fetchOperatorInbox.mockReset().mockResolvedValue(projection);
  api.approveImprovementCandidate.mockReset().mockResolvedValue({
    action: "approve",
    status: "approved",
    review: { ...review, candidate: { ...review.candidate, status: "approved" } },
  });
  api.rejectImprovementCandidate.mockReset().mockResolvedValue({
    action: "reject",
    status: "rejected",
    review: { ...review, candidate: { ...review.candidate, status: "rejected" } },
  });
  api.snoozeImprovementCandidate
    .mockReset()
    .mockImplementation(async (_id: string, input: { snoozeUntil: string }) => ({
      action: "snooze",
      status: "snoozed",
      review: {
        ...review,
        reminderAt: input.snoozeUntil,
        candidate: { ...review.candidate, suppressionUntil: input.snoozeUntil },
      },
    }));
  api.validateImprovementCandidate.mockReset().mockResolvedValue({ action: "validate", status: "validated", review });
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

/** The Inbox area keeps the Inbox cached; seed it from the mocked owner read, then forget that read. */
async function seedCachedInbox(workspaceId: string) {
  client.setQueryData(queryKeys.inbox(workspaceId), await api.fetchOperatorInbox(workspaceId));
  api.fetchOperatorInbox.mockClear();
}

async function render() {
  await seedCachedInbox("workspace-a");
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InboxImprovementProposalDetail item={item} workspaceId="workspace-a" />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

/** Make the next review read hang, invalidate, and let the refetch status reach React. */
async function startRecheck() {
  let release!: () => void;
  api.fetchCuratorReviewItem.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(review);
      }),
  );
  await act(async () => {
    void client.invalidateQueries({ queryKey: ["improvement"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return async () => {
    await act(async () => release());
    await vi.waitFor(() => expect(container.textContent).not.toContain("Checking for changes…"));
  };
}

describe("Inbox improvement proposal review", () => {
  it("keeps the review and its decisions, disabled, while it is rechecked", async () => {
    await render();
    const finish = await startRecheck();
    expect(container.textContent).toContain("Checking for changes…");
    expect(container.textContent).toContain("Improve routing");
    expect(button("Keep proposal").disabled).toBe(true);
    await finish();
    expect(button("Keep proposal").disabled).toBe(false);
  });

  it("keeps with a primary button and discards with a secondary one, in place", async () => {
    await render();
    expect(button("Keep proposal").className).toContain("bg-accent");
    expect(button("Discard proposal").className).toContain("bg-raised");
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("text-status-failed hover:bg-sunken");
  });

  it("keeps the review beside a failed recheck", async () => {
    await render();
    api.fetchCuratorReviewItem.mockRejectedValueOnce(new Error("Gateway offline"));
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["improvement"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.textContent).toContain("Improve routing");
    expect(container.textContent).toContain("Showing the last version from");
  });

  it("requires a current scoped, ready and clean owner record", () => {
    expect(canDecideImprovementProposal(item, review, "workspace-a", "approve")).toBe(true);
    expect(
      canDecideImprovementProposal(
        item,
        { ...review, candidate: { ...review.candidate, workspaceId: "workspace-b" } },
        "workspace-a",
        "approve",
      ),
    ).toBe(false);
    expect(
      canDecideImprovementProposal(item, { ...review, corruptionStatus: "corrupt" }, "workspace-a", "approve"),
    ).toBe(false);
    expect(
      canDecideImprovementProposal(
        item,
        { ...review, actionStatuses: { ...review.actionStatuses, approve: "blocked" } },
        "workspace-a",
        "approve",
      ),
    ).toBe(false);
  });

  it("confirms keep only after fresh Inbox and owner reads", async () => {
    await render();
    // Opening checks the cached Inbox; only the decision re-reads it.
    expect(api.fetchOperatorInbox).not.toHaveBeenCalled();
    await act(async () => button("Keep proposal").click());
    await settle();
    expect(api.fetchOperatorInbox).toHaveBeenCalledTimes(1);
    // Open, the decision's re-read, then the decided record is reset and read once more.
    expect(api.fetchCuratorReviewItem).toHaveBeenCalledTimes(3);
    expect(api.approveImprovementCandidate).toHaveBeenCalledWith("candidate-a", {
      reviewPrecondition: review.reviewPrecondition,
    });
    expect(container.textContent).toContain("Proposal kept. It is not active yet; turning it on is a separate step.");
  });

  it("withholds a decision if the reviewed candidate changed", async () => {
    await render();
    api.fetchCuratorReviewItem.mockResolvedValueOnce({
      ...review,
      candidate: { ...review.candidate, summary: "Changed" },
    });
    await act(async () => button("Discard proposal").click());
    await settle();
    expect(api.rejectImprovementCandidate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("action readiness changed");
  });

  it("locks another decision after an uncertain owner response", async () => {
    await render();
    api.rejectImprovementCandidate.mockRejectedValueOnce(new Error("Network lost"));
    await act(async () => button("Discard proposal").click());
    await settle();
    expect(container.textContent).toContain("Decision outcome is uncertain");
    expect(container.textContent).not.toContain("Discard proposal");
    expect(api.rejectImprovementCandidate).toHaveBeenCalledTimes(1);
  });

  it("keeps the decisions available after the owner refuses one", async () => {
    await render();
    api.rejectImprovementCandidate.mockRejectedValueOnce(
      new ApiRequestError("API error 409", { kind: "http", method: "POST", path: "/x", status: 409 }),
    );
    await act(async () => button("Discard proposal").click());
    await settle();
    expect(container.textContent).toContain("This changed somewhere else");
    expect(container.textContent).not.toContain("uncertain");
    expect(button("Discard proposal").disabled).toBe(false);
    await act(async () => button("Discard proposal").click());
    await settle();
    expect(api.rejectImprovementCandidate).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Proposal discarded.");
  });

  it("opens the page that lists these proposals", async () => {
    await render();
    const link = [...container.querySelectorAll("a")].find((entry) => entry.textContent === "Open Improvement");
    expect(link?.getAttribute("href")).toContain("/system/improvement");
  });

  it("puts a proposal off for a week, and says when it comes back", async () => {
    await render();
    const before = Date.now();
    await act(async () => button("Remind me in a week").click());
    await settle();
    expect(api.snoozeImprovementCandidate).toHaveBeenCalledTimes(1);
    const [candidateId, input] = api.snoozeImprovementCandidate.mock.calls[0] as [
      string,
      { snoozeUntil: string; reviewPrecondition: unknown },
    ];
    expect(candidateId).toBe("candidate-a");
    // Without it, the Gateway couldn't tell that somebody decided meanwhile.
    expect(input.reviewPrecondition).toEqual(review.reviewPrecondition);
    const week = 7 * 24 * 60 * 60 * 1000;
    expect(Date.parse(input.snoozeUntil)).toBeGreaterThanOrEqual(before + week);
    expect(Date.parse(input.snoozeUntil)).toBeLessThan(before + week + 60_000);
    expect(container.textContent).toContain(`You'll see it here again on ${formatDate(input.snoozeUntil)}.`);
    expect(container.textContent).not.toContain("Remind me in a week");
    expect(api.approveImprovementCandidate).not.toHaveBeenCalled();
    expect(api.rejectImprovementCandidate).not.toHaveBeenCalled();
  });

  it.each([
    ["has no date", () => ({})],
    [
      "has the date, but of a proposal that was decided",
      (suppressionUntil: string) => ({ status: "approved", suppressionUntil }),
    ],
  ])("doesn't promise that it comes back when the answer %s", async (_answer, candidate) => {
    api.snoozeImprovementCandidate.mockImplementation(async (_id: string, input: { snoozeUntil: string }) => ({
      action: "snooze",
      status: "snoozed",
      review: { ...review, candidate: { ...review.candidate, ...candidate(input.snoozeUntil) } },
    }));
    await render();
    await act(async () => button("Remind me in a week").click());
    await settle();
    expect(container.textContent).not.toContain("You'll see it here again");
    expect(container.textContent).toContain("Open Improvement to check");
  });

  it.each(["Keep proposal", "Discard proposal", "Remind me in a week"])(
    "keeps the keyboard's place on %s while it is saved, and offers it again when it is refused",
    async (label) => {
      let refuse!: (reason: unknown) => void;
      for (const action of [
        api.approveImprovementCandidate,
        api.rejectImprovementCandidate,
        api.snoozeImprovementCandidate,
      ])
        action.mockImplementation(() => new Promise((_resolve, reject) => (refuse = reject)));
      await render();
      const all = ["Keep proposal", "Discard proposal", "Remind me in a week"].map(button);
      const pressed = button(label);
      pressed.focus();
      await act(async () => pressed.click());
      await settle();
      expect(pressed.getAttribute("aria-busy")).toBe("true");
      // A button that is really disabled loses the focus in a browser.
      expect(all.filter((entry) => !entry.disabled)).toEqual([pressed]);
      await act(async () =>
        refuse(new ApiRequestError("API error 409", { kind: "http", method: "POST", path: "/x", status: 409 })),
      );
      await settle();
      expect(document.activeElement).toBe(pressed);
      expect(pressed.hasAttribute("aria-busy")).toBe(false);
      expect(all.some((entry) => entry.disabled)).toBe(false);
    },
  );

  it("leads the keyboard from the check to the decision, without pressing it", async () => {
    api.fetchCuratorReviewItem.mockResolvedValue(unchecked);
    let answer!: (value: unknown) => void;
    api.validateImprovementCandidate.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await render();
    const check = button("Check this version");
    check.focus();
    await act(async () => check.click());
    await settle();
    expect(check.getAttribute("aria-busy")).toBe("true");
    expect(check.disabled).toBe(false);

    api.fetchCuratorReviewItem.mockResolvedValue(review);
    await act(async () => answer({ action: "validate", status: "validated", review }));
    // Before anything is read again, and after it.
    for (const wait of [async () => undefined, settle]) {
      await wait();
      const place = document.activeElement!;
      expect(place.tagName).not.toBe("BUTTON");
      expect(place.querySelector("button")).toBe(button("Keep proposal"));
    }
    expect(button("Keep proposal").disabled).toBe(false);
  });

  it("leaves the keyboard where it is when somebody went on during the check", async () => {
    api.fetchCuratorReviewItem.mockResolvedValue(unchecked);
    let answer!: (value: unknown) => void;
    api.validateImprovementCandidate.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await render();
    await act(async () => button("Check this version").click());
    await settle();
    const link = container.querySelector("a")!;
    link.focus();
    await act(async () => answer({ action: "validate", status: "validated", review }));
    await settle();
    expect(document.activeElement).toBe(link);
  });

  it("checks a version that has no check yet, and then offers the decision", async () => {
    api.fetchCuratorReviewItem.mockResolvedValue(unchecked);
    await render();
    expect(container.textContent).toContain("This version hasn't been checked yet.");
    expect(container.textContent).not.toContain("must pass validation");
    expect([...container.querySelectorAll("button")].map((entry) => entry.textContent)).not.toContain("Keep proposal");
    api.validateImprovementCandidate.mockImplementation(async () => {
      api.fetchCuratorReviewItem.mockResolvedValue(review);
      return { action: "validate", status: "validated", review };
    });
    await act(async () => button("Check this version").click());
    await settle();
    expect(api.validateImprovementCandidate).toHaveBeenCalledExactlyOnceWith("candidate-a", {});
    await vi.waitFor(() => expect(container.textContent).toContain("Checked. You can decide now."));
    expect(button("Keep proposal").disabled).toBe(false);
    expect(container.textContent).not.toContain("hasn't been checked yet");
  });

  it("doesn't offer a check that already passed", async () => {
    await render();
    expect([...container.querySelectorAll("button")].map((entry) => entry.textContent)).not.toContain(
      "Check this version",
    );
  });

  it("keeps older Gateway records inspectable without offering unbound decisions", async () => {
    api.fetchCuratorReviewItem.mockResolvedValue({ ...review, reviewPrecondition: undefined });
    await render();
    expect(container.textContent).toContain("Improve routing");
    expect(container.textContent).toContain("Update GoatCitadel");
    expect([...container.querySelectorAll("button")].map((entry) => entry.textContent)).not.toContain("Keep proposal");
    expect([...container.querySelectorAll("button")].map((entry) => entry.textContent)).not.toContain(
      "Discard proposal",
    );
    expect(api.approveImprovementCandidate).not.toHaveBeenCalled();
    expect(api.rejectImprovementCandidate).not.toHaveBeenCalled();
  });

  it("withholds an owner binding that differs from the displayed candidate revision", () => {
    expect(
      canDecideImprovementProposal(
        item,
        { ...review, reviewPrecondition: { ...review.reviewPrecondition!, expectedChangeHash: "new-hash" } },
        "workspace-a",
        "approve",
      ),
    ).toBe(false);
    expect(
      canDecideImprovementProposal(
        item,
        { ...review, reviewPrecondition: { ...review.reviewPrecondition!, workspaceId: "workspace-b" } },
        "workspace-a",
        "reject",
      ),
    ).toBe(false);
  });

  it("locks a receipt for a different candidate revision without claiming the reviewed version was saved", async () => {
    api.approveImprovementCandidate.mockResolvedValue({
      action: "approve",
      status: "approved",
      review: {
        ...review,
        candidate: { ...review.candidate, status: "approved", currentRevisionId: "revision-b" },
      },
    });
    await render();
    await act(async () => button("Keep proposal").click());
    await settle();
    expect(container.textContent).toContain("Decision outcome is uncertain");
    expect(container.textContent).not.toContain("Proposal kept.");
  });
});
