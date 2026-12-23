// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OperatorInboxItem, TraceMemoryCandidateRecord } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { InboxMemoryProposalDetail } from "./InboxMemoryProposalDetail";
import { canResolveInboxMemoryProposal } from "./memory-proposal-guard";

const api = vi.hoisted(() => ({
  fetchTraceMemoryCandidate: vi.fn(),
  fetchTraceMemoryCandidates: vi.fn(),
  promoteTraceMemoryCandidate: vi.fn(),
  rejectTraceMemoryCandidate: vi.fn(),
  fetchTrustedMemoryLearnings: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/memory", () => api);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace-a" }),
}));

const item: OperatorInboxItem = {
  id: "memory_proposal:candidate-a",
  kind: "memory_proposal",
  group: "proposals",
  title: "Review memory proposal",
  summary: "Use the project style guide.",
  createdAt: "2026-09-28T12:00:00.000Z",
  updatedAt: "2026-09-28T12:01:00.000Z",
  source: { workspaceId: "workspace-a", proposalId: "candidate-a" },
  href: "/library/memory?shell=classic",
};
const candidate: TraceMemoryCandidateRecord = {
  candidateId: "candidate-a",
  reviewHash: "a".repeat(64),
  workspaceId: "workspace-a",
  candidateType: "repo_fact",
  status: "proposed",
  sourceText: "A project discussion",
  proposedInsight: "Use the project style guide.",
  confidence: 0.9,
  sourceRefs: [{ sourceType: "session", sourceRef: "session-a" }],
  authority: "agent_proposed",
  dedupeKey: "key-a",
  createdAt: "2026-09-28T12:00:00.000Z",
  updatedAt: "2026-09-28T12:01:00.000Z",
};

let root: Root;
let container: HTMLDivElement;

function button(label: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  api.fetchTraceMemoryCandidate.mockReset().mockResolvedValue(candidate);
  api.fetchTraceMemoryCandidates.mockReset();
  api.promoteTraceMemoryCandidate.mockReset().mockResolvedValue({
    learningId: "learning-a",
    workspaceId: "workspace-a",
    status: "trusted",
    insight: candidate.proposedInsight,
    sourceRefs: candidate.sourceRefs,
  });
  api.rejectTraceMemoryCandidate.mockReset().mockResolvedValue({ ...candidate, status: "rejected" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InboxMemoryProposalDetail item={item} workspaceId="workspace-a" />
      </QueryClientProvider>,
    ),
  );
  await settle();
  return client;
}

/** Make the next proposal read hang, invalidate, and let the refetch status reach React. */
async function startRecheck(client: QueryClient) {
  let release!: () => void;
  api.fetchTraceMemoryCandidate.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(candidate);
      }),
  );
  await act(async () => {
    void client.invalidateQueries({ queryKey: ["memory"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return async () => {
    await act(async () => release());
    await vi.waitFor(() => expect(container.textContent).not.toContain("Checking for changes…"));
  };
}

describe("Inbox memory proposal review", () => {
  it("requires the exact proposed workspace record", () => {
    expect(canResolveInboxMemoryProposal(item, candidate, candidate, "workspace-a")).toBe(true);
    expect(
      canResolveInboxMemoryProposal(item, candidate, { ...candidate, proposedInsight: "Changed" }, "workspace-a"),
    ).toBe(false);
    expect(
      canResolveInboxMemoryProposal(item, candidate, { ...candidate, workspaceId: "workspace-b" }, "workspace-a"),
    ).toBe(false);
    expect(canResolveInboxMemoryProposal(item, candidate, { ...candidate, status: "promoted" }, "workspace-a")).toBe(
      false,
    );
    expect(
      canResolveInboxMemoryProposal(
        { ...item, source: { workspaceId: "workspace-a", proposalId: "other" } },
        candidate,
        candidate,
        "workspace-a",
      ),
    ).toBe(false);
  });

  it("shows the source excerpt as a plain block with no border (U-IN-002)", async () => {
    await render();
    const excerpt = [...container.querySelectorAll("details")].find(
      (item) => item.querySelector("summary")?.textContent === "Source excerpt",
    );
    expect(excerpt?.className).toContain("bg-sunken");
    expect(excerpt?.className).not.toMatch(/(^|\s)border(\s|$)/);
  });

  it("shows the current proposal and promotes in place after a fresh owner read", async () => {
    await render();
    expect(container.textContent).toContain("Proposed insight: Use the project style guide.");
    expect(api.fetchTraceMemoryCandidate).toHaveBeenCalledWith("candidate-a", {
      workspaceId: "workspace-a",
      signal: expect.any(AbortSignal),
    });
    expect(api.fetchTraceMemoryCandidates).not.toHaveBeenCalled();
    await act(async () => button("Promote to memory").click());
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    await settle();
    // Open, the decision's re-read, then the decided record is reset and read once more.
    expect(api.fetchTraceMemoryCandidate).toHaveBeenCalledTimes(3);
    expect(api.promoteTraceMemoryCandidate).toHaveBeenCalledWith("candidate-a", {
      workspaceId: "workspace-a",
      expectedReviewHash: "a".repeat(64),
    });
    expect(container.textContent).toContain("Promoted to workspace memory");
    const memoryLink = [...container.querySelectorAll("a")].find((link) => link.textContent === "Open Memory");
    expect(memoryLink?.getAttribute("href")).toContain("/library/memory");
    expect(container.textContent).not.toContain("Promote to memory");
  });

  it("shows the saved lesson a proposal replaces and names it in the decision", async () => {
    api.fetchTraceMemoryCandidate.mockResolvedValue({
      ...candidate,
      promotionEligibility: {
        allowed: true,
        replaces: { learningId: "lesson-1", insight: "Use the old style guide.", sourceHash: "b".repeat(64) },
      },
    });
    await render();
    expect(container.textContent).toContain("Replaces the saved lesson: Use the old style guide.");
    await act(async () => button("Promote to memory").click());
    await settle();
    expect(api.promoteTraceMemoryCandidate).toHaveBeenCalledWith("candidate-a", {
      workspaceId: "workspace-a",
      expectedReviewHash: "a".repeat(64),
      resolution: { kind: "replace", learningId: "lesson-1", expectedSourceHash: "b".repeat(64) },
    });
  });

  it("lets the operator choose which lesson a proposal replaces", async () => {
    api.fetchTraceMemoryCandidate.mockResolvedValue({
      ...candidate,
      promotionEligibility: {
        allowed: false,
        needsChoice: true,
        reason: "Which saved preference should this replace?",
      },
    });
    api.fetchTrustedMemoryLearnings.mockResolvedValue({
      items: [
        {
          learningId: "lesson-1",
          workspaceId: "workspace-a",
          status: "trusted",
          insight: "Use the old style guide.",
          sourceHash: "b".repeat(64),
        },
      ],
    });
    await render();
    await settle();
    const option = [...container.querySelectorAll("label")].find(
      (label) => label.textContent === "Use the old style guide.",
    )!;
    await act(async () => option.querySelector("input")!.click());
    await act(async () => button("Replace lesson").click());
    await settle();
    expect(api.promoteTraceMemoryCandidate).toHaveBeenCalledWith("candidate-a", {
      workspaceId: "workspace-a",
      expectedReviewHash: "a".repeat(64),
      resolution: { kind: "replace", learningId: "lesson-1", expectedSourceHash: "b".repeat(64) },
    });
  });

  it("keeps the proposal and its decisions, disabled, while it is rechecked", async () => {
    const client = await render();
    const finish = await startRecheck(client);
    expect(container.textContent).toContain("Checking for changes…");
    expect(container.textContent).toContain("Proposed insight: Use the project style guide.");
    expect(button("Promote to memory").disabled).toBe(true);
    expect(button("Reject proposal").disabled).toBe(true);
    await finish();
    expect(button("Promote to memory").disabled).toBe(false);
  });

  it("promotes with a primary button and rejects with a secondary one, never in the danger style", async () => {
    await render();
    expect(button("Promote to memory").className).toContain("bg-accent");
    expect(button("Reject proposal").className).toContain("bg-raised");
    expect(document.body.innerHTML).not.toContain("text-status-failed hover:bg-sunken");
  });

  it("keeps the proposal beside a failed recheck", async () => {
    const client = await render();
    api.fetchTraceMemoryCandidate.mockRejectedValueOnce(new Error("Gateway offline"));
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["memory"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.textContent).toContain("Proposed insight: Use the project style guide.");
    expect(container.textContent).toContain("Showing the last version from");
  });

  it("does not mutate when the current proposal changed", async () => {
    await render();
    api.fetchTraceMemoryCandidate.mockResolvedValueOnce({ ...candidate, proposedInsight: "Changed" });
    await act(async () => button("Reject proposal").click());
    await settle();
    expect(api.rejectTraceMemoryCandidate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("The proposal changed or left the pending queue");
  });

  it("rejects a memory proposal in place and checks the owner response", async () => {
    await render();
    await act(async () => button("Reject proposal").click());
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    await settle();
    expect(api.rejectTraceMemoryCandidate).toHaveBeenCalledWith("candidate-a", {
      workspaceId: "workspace-a",
      expectedReviewHash: "a".repeat(64),
    });
    expect(container.textContent).toContain("Proposal rejected.");
  });

  it("treats a mismatched mutation response as uncertain", async () => {
    await render();
    api.promoteTraceMemoryCandidate.mockResolvedValueOnce({
      learningId: "learning-b",
      workspaceId: "workspace-b",
      status: "trusted",
      insight: candidate.proposedInsight,
      sourceRefs: candidate.sourceRefs,
    });
    await act(async () => button("Promote to memory").click());
    await settle();
    expect(container.textContent).toContain("Decision outcome is uncertain");
    expect(container.textContent).not.toContain("Promoted to workspace memory");
  });

  it("locks decisions after an uncertain mutation result", async () => {
    await render();
    api.promoteTraceMemoryCandidate.mockRejectedValueOnce(new Error("Network lost"));
    await act(async () => button("Promote to memory").click());
    await settle();
    expect(container.textContent).toContain("Decision outcome is uncertain");
    expect(container.textContent).not.toContain("Promote to memory");
    expect(api.promoteTraceMemoryCandidate).toHaveBeenCalledTimes(1);
  });

  it("keeps the decisions available after the owner refuses one", async () => {
    await render();
    api.promoteTraceMemoryCandidate.mockRejectedValueOnce(
      new ApiRequestError("API error 400", {
        kind: "http",
        method: "POST",
        path: "/x",
        status: 400,
        body: { message: "Insight is required." },
      }),
    );
    await act(async () => button("Promote to memory").click());
    await settle();
    expect(container.textContent).toContain("Insight is required.");
    expect(container.textContent).not.toContain("uncertain");
    expect(button("Promote to memory").disabled).toBe(false);
    await act(async () => button("Promote to memory").click());
    await settle();
    expect(api.promoteTraceMemoryCandidate).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Promoted to workspace memory");
  });

  it("withholds actions for a foreign workspace owner record", async () => {
    api.fetchTraceMemoryCandidate.mockResolvedValue({ ...candidate, workspaceId: "workspace-b" });
    await render();
    expect(container.textContent).toContain("belongs to another workspace");
    expect(container.textContent).not.toContain("Promote to memory");
  });

  it.each([
    [
      "missing",
      () =>
        api.fetchTraceMemoryCandidate.mockRejectedValue(
          new ApiRequestError("API error 404", { kind: "http", method: "GET", path: "/x", status: 404 }),
        ),
    ],
    ["decided", () => api.fetchTraceMemoryCandidate.mockResolvedValue({ ...candidate, status: "rejected" })],
  ])("says a %s proposal is no longer waiting", async (_label, arrange) => {
    arrange();
    await render();
    expect(container.textContent).toContain("This proposal is no longer waiting.");
    expect(container.textContent).not.toContain("Promote to memory");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
