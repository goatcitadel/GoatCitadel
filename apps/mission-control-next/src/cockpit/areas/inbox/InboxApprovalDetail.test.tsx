// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApprovalRequest, OperatorInboxItem } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { UiPreferencesProvider, useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { InboxApprovalDetail } from "./InboxApprovalDetail";

const api = vi.hoisted(() => ({
  fetchApprovalReplay: vi.fn(async () => ({
    approval: { ...approval, status: "approved", linkage: { workspaceId: "default" } },
    effects: [],
    events: [],
  })),
  fetchApproval: vi.fn(),
  fetchApprovals: vi.fn(),
  fetchOperatorInbox: vi.fn(),
  fetchDurableRun: vi.fn(),
  fetchRuntimeLifecycle: vi.fn(
    async (): Promise<Record<string, unknown>> => ({
      approval: { ...approval, linkage: { workspaceId: "default" } },
      canonical: { approvalId: approval.approvalId },
      turns: [],
    }),
  ),
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: api.fetchApproval,
  fetchApprovalReplay: api.fetchApprovalReplay,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchApprovals: api.fetchApprovals,
  fetchApprovalReplay: api.fetchApprovalReplay,
  fetchRuntimeLifecycle: api.fetchRuntimeLifecycle,
  fetchDurableRun: api.fetchDurableRun,
}));
vi.mock("@goatcitadel/mission-control-shared/api/operator-inbox", () => ({
  fetchOperatorInbox: api.fetchOperatorInbox,
}));
vi.mock("@goatcitadel/mission-control-shared/api/durable", () => ({ fetchDurableRun: api.fetchDurableRun }));
vi.mock("@goatcitadel/mission-control-shared/api/workspaces", () => ({
  fetchWorkspaces: vi.fn(async () => ({ items: [] })),
}));
const specialist = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("./specialist-approval-evidence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./specialist-approval-evidence")>()),
  readSpecialistEvidence: specialist.read,
}));
const notFound = () => new ApiRequestError("API error 404", { kind: "http", method: "GET", path: "/x", status: 404 });
// Records the props each render of the decision bar receives, so a test can check the scope and review step.
const actions = vi.hoisted(() => ({ props: vi.fn() }));
const practice = vi.hoisted(() => ({ active: false }));
vi.mock("@goatcitadel/mission-control-shared/api/gateway-transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/gateway-transport")>()),
  isPracticeGateway: () => practice.active,
}));
vi.mock("./InboxApprovalActions", () => ({
  InboxApprovalActions: (props: {
    checking?: boolean;
    workspaceId: string | null;
    reviewedInPlace?: boolean;
    withholdApprove?: boolean;
    onResolved: (message: string) => void;
    onInvalidated: (message?: string) => void;
  }) => {
    actions.props(props);
    const { checking, onResolved, onInvalidated } = props;
    return (
      <>
        <button type="button" disabled={checking}>
          Decision controls
        </button>
        <button type="button" onClick={() => onResolved("Approved decision recorded.")}>
          Record decision
        </button>
        <button type="button" onClick={() => onInvalidated()}>
          Report changed record
        </button>
        <button
          type="button"
          onClick={() =>
            onInvalidated("Specialist review changed. Refresh and review the current target before approving.")
          }
        >
          Report specialist change
        </button>
      </>
    );
  },
}));

const approval: ApprovalRequest = {
  approvalId: "approval-a",
  kind: "tool_invoke",
  riskLevel: "caution",
  status: "pending",
  payload: {},
  preview: { commands: ["pnpm test"] },
  createdAt: "2026-10-03T00:00:00Z",
  explanationStatus: "not_requested",
};
const item: OperatorInboxItem = {
  id: "approval:approval-a",
  kind: "approval",
  group: "needs_decision",
  title: "Run tests",
  summary: "pnpm test",
  createdAt: "2026-10-03T00:00:00Z",
  source: { workspaceId: "default", approvalId: "approval-a" },
  href: "/inbox",
};

let root: Root;
const decisionControls = () =>
  [...container.querySelectorAll("button")].find((button) => button.textContent === "Decision controls")!;
let container: HTMLDivElement;
let client: QueryClient;

/** Query results reach React on zero-delay timers, so let them fire inside act until the view settles. */
async function settleUntil(done: () => boolean) {
  for (let pass = 0; pass < 20 && !done(); pass += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

beforeEach(() => {
  practice.active = false;
  api.fetchApproval.mockReset();
  api.fetchApprovals.mockReset();
  api.fetchOperatorInbox.mockReset();
  actions.props.mockReset();
  api.fetchApproval.mockResolvedValue(approval);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

describe("Inbox approval detail", () => {
  it("hides a decision notice when the selected approval changes", async () => {
    const render = async (selected: OperatorInboxItem) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <InboxApprovalDetail item={selected} workspaceId="default" />
          </QueryClientProvider>,
        ),
      );
    await render(item);
    const action = () =>
      [...container.querySelectorAll("button")].find((button) => button.textContent === "Record decision");
    await settleUntil(() => Boolean(action()));
    await act(async () => action()!.click());
    expect(container.textContent).toContain("Approved decision recorded.");
    api.fetchApproval.mockResolvedValue({ ...approval, approvalId: "approval-b" });
    await render({ ...item, id: "approval:approval-b", source: { ...item.source, approvalId: "approval-b" } });
    await settleUntil(() => Boolean(action()));
    expect(container.textContent).not.toContain("Approved decision recorded.");
  });

  it("mounts deny-only decisions for a generic approval with no preview", async () => {
    api.fetchApproval.mockResolvedValue({ ...approval, preview: undefined });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await settleUntil(() => Boolean(decisionControls()));
    expect(actions.props).toHaveBeenLastCalledWith(expect.objectContaining({ withholdApprove: true }));
  });

  it("mounts the Calendar decision controls without a compact preview", async () => {
    api.fetchApproval.mockResolvedValue({
      ...approval,
      kind: "calendar.list",
      preview: { toolName: "calendar.list" },
      linkage: { workspaceId: "default", sessionId: "chat-a", turnId: "turn-a" },
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await settleUntil(() => Boolean(decisionControls()));
    expect(decisionControls().disabled).toBe(false);
    expect(actions.props).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "chat-a", onTemporaryGrantResolved: expect.any(Function) }),
    );
  });

  it.each([
    { active: false, turnId: "turn-a", expectedSessionId: "chat-a" },
    { active: false, turnId: undefined, expectedSessionId: undefined },
    { active: true, turnId: undefined, expectedSessionId: "chat-a" },
  ])(
    "supplies the Chat allowance context from a linked turn or practice ($active, $turnId)",
    async ({ active, turnId, expectedSessionId }) => {
      practice.active = active;
      api.fetchApproval.mockResolvedValue({
        ...approval,
        kind: "docs.search",
        preview: { reviewKind: "knowledge.operation", toolName: "docs.search", target: "Workspace", query: "offsite" },
        linkage: {
          workspaceId: "default",
          sessionId: "chat-a",
          turnId,
          actionType: "tool.invoke",
          toolName: "docs.search",
        },
      });
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <InboxApprovalDetail item={item} workspaceId="default" />
          </QueryClientProvider>,
        ),
      );
      await settleUntil(() => Boolean(decisionControls()));
      expect(actions.props).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: expectedSessionId,
          onTemporaryGrantResolved: expectedSessionId ? expect.any(Function) : undefined,
        }),
      );
    },
  );
  it("explains the recorded commands individually and avoids classifying a shortened command", async () => {
    const longCommand = "echo " + "sample ".repeat(24) + "end marker";
    api.fetchApproval.mockResolvedValue({
      ...approval,
      preview: { commands: ["echo first", "echo second", longCommand] },
      shellExplanations: [
        {
          command: "echo second",
          parsed: true,
          program: "echo",
          summary: "Stored second",
          details: [],
          risks: [],
          highestRisk: "info",
        },
        {
          command: "echo first",
          parsed: true,
          program: "echo",
          summary: "Stored first",
          details: [],
          risks: [],
          highestRisk: "info",
        },
      ],
    } satisfies ApprovalRequest);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    const explanations = () => container.querySelector('[aria-label="Command explanations"]');
    await settleUntil(() => Boolean(explanations()));
    expect([...explanations()!.querySelectorAll("summary")].map((entry) => entry.textContent)).toEqual([
      "Stored first · Caution",
      "Stored second · Caution",
      "Command preview is shortened",
    ]);
    expect(explanations()?.textContent).not.toContain("end marker");
  });

  it.each(["llama_cpp_setup", "llama_cpp_configuration", "unrelated"])(
    "exposes the native setup return only for the supported %s target",
    async (targetResourceId) => {
      api.fetchApproval.mockResolvedValue({
        ...approval,
        kind: "change_plan_effect",
        payload: { targetResourceId },
        linkage: { workspaceId: "default" },
      });
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <InboxApprovalDetail item={item} workspaceId="default" />
          </QueryClientProvider>,
        ),
      );
      await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
      const link = [...container.querySelectorAll("a")].find(
        (item) => item.textContent === "Return to llama.cpp setup",
      );
      if (targetResourceId === "unrelated") expect(link).toBeUndefined();
      else expect(link?.getAttribute("href")).toBe("/settings/models?shell=cockpit#local-ai");
    },
  );
  it("keeps the approval and its decision controls while the record is rechecked", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("Decision controls"));
    let release!: () => void;
    api.fetchApproval.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(approval);
        }),
    );
    await act(async () => {
      void client.invalidateQueries();
      // Query status reaches React on a zero-delay timer; let it fire inside act.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Checking for changes…");
    expect(container.textContent).toContain("Decision controls");
    expect(decisionControls().disabled).toBe(true);
    expect(container.textContent).not.toContain("Loading the current approval…");
    await act(async () => release());
    await vi.waitFor(() => expect(container.textContent).not.toContain("Checking for changes…"));
    expect(decisionControls().disabled).toBe(false);
  });

  it("keeps the approval beside a failed recheck and says how old it is", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    api.fetchApproval.mockRejectedValueOnce(
      new ApiRequestError("API error 503", { kind: "http", method: "GET", path: "/x", status: 503 }),
    );
    await act(async () => {
      void client.invalidateQueries();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settleUntil(() => Boolean(container.querySelector('[role="alert"]')));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain("Decision controls");
    expect(container.textContent).toContain("pnpm test");
    expect(container.textContent).toMatch(/Showing the last version from \d/);
    expect(container.textContent).not.toContain("no longer waiting");
  });

  it.each([
    ["Record decision", "Approved decision recorded."],
    ["Report changed record", "The approval changed. Review the refreshed record before deciding."],
    ["Report specialist change", "Specialist review changed. Refresh and review the current target before approving."],
  ])("drops the settled record while the queue is re-read after %s", async (action, notice) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    expect(container.textContent).toContain("Decision controls");
    let release!: () => void;
    api.fetchApproval.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          release = () => reject(notFound());
        }),
    );
    await act(async () => {
      [...container.querySelectorAll("button")].find((button) => button.textContent === action)!.click();
      // Query status reaches React on a zero-delay timer; let it fire inside act.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The superseded record and its controls leave. Outside the Inbox page the notice takes focus, so it is read
    // once without being a second live region (IN-07).
    expect(container.textContent).not.toContain("Decision controls");
    const shown = container.querySelector("[data-inbox-decision-notice]");
    expect(shown?.textContent).toBe(notice);
    expect(shown?.getAttribute("role")).toBeNull();
    await act(async () => release());
    await settleUntil(() => !container.textContent?.includes("Loading the current approval"));
    expect(container.textContent).not.toContain("This approval could not be found from this workspace.");
    expect(container.textContent).toContain(notice);
    expect(document.activeElement?.textContent).toBe(notice);
  });

  it("opens with one read of the approval by id and no Inbox or queue read", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    expect(api.fetchApproval).toHaveBeenCalledExactlyOnceWith("approval-a", {
      workspaceId: "default",
      signal: expect.any(AbortSignal),
    });
    expect(api.fetchApprovals).not.toHaveBeenCalled();
    expect(api.fetchOperatorInbox).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing approval", () => api.fetchApproval.mockRejectedValue(notFound())],
    [
      "a decided approval",
      () =>
        api.fetchApproval.mockResolvedValue({ ...approval, status: "approved", linkage: { workspaceId: "default" } }),
    ],
  ])("says what is known about %s and offers no decision", async (_label, arrange) => {
    arrange();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
    await settleUntil(() =>
      Boolean(
        container.textContent?.includes(_label === "a decided approval" ? "Decision recorded" : "could not be found"),
      ),
    );
    expect(container.textContent).toContain(
      _label === "a decided approval"
        ? "Decision recorded: Approved"
        : "This approval could not be found from this workspace.",
    );
    // A missing read does not say whether the approval still waits elsewhere.
    expect(container.textContent).not.toContain("no longer waiting");
    expect(container.textContent).not.toContain("Decision controls");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

it("retains decided approval evidence without decision controls", async () => {
  api.fetchApproval.mockResolvedValue({ ...approval, status: "approved", linkage: { workspaceId: "default" } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InboxApprovalDetail item={item} workspaceId="default" />
      </QueryClientProvider>,
    ),
  );
  await settleUntil(() => Boolean(container.textContent?.includes("Approved")));
  expect(container.textContent).toContain("Approved");
  expect(container.textContent).toContain("pnpm test");
  expect(container.textContent).not.toContain("Decision controls");
});

it("shows linked execution independently of the approved decision", async () => {
  api.fetchApproval.mockResolvedValue({ ...approval, status: "approved", linkage: { workspaceId: "default" } });
  // The original run comes from the Gateway canonical lifecycle, never from an approval-supplied run id.
  api.fetchRuntimeLifecycle.mockResolvedValueOnce({
    approval: { ...approval, linkage: { workspaceId: "default" } },
    canonical: { approvalId: approval.approvalId, runId: "run-a" },
    turns: [],
  });
  api.fetchDurableRun.mockResolvedValueOnce({
    runId: "run-a",
    workflowKey: "remediation.apply",
    status: "waiting",
    payload: { workspaceId: "default" },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <InboxApprovalDetail item={item} workspaceId="default" />
      </QueryClientProvider>,
    ),
  );
  await settleUntil(() => Boolean(container.textContent?.includes("Original linked work: Waiting")));
  expect(container.textContent).toContain("Original linked work: Waiting");
  expect(container.textContent).toContain("Approved");
  expect(container.textContent).not.toContain("Decision controls");
});

describe("Inbox approval detail states (IN-05, IN-07, IN-16)", () => {
  function render(onDecision?: (message: string, settled: boolean) => void) {
    return act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={item} workspaceId="default" onDecision={onDecision} />
        </QueryClientProvider>,
      ),
    );
  }

  it("hands the outcome to the Inbox page and leaves focus to it", async () => {
    const onDecision = vi.fn();
    await render(onDecision);
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    const trigger = [...container.querySelectorAll("button")].find((b) => b.textContent === "Record decision")!;
    trigger.focus();
    await act(async () => trigger.click());
    expect(onDecision).toHaveBeenCalledExactlyOnceWith("Approved decision recorded.", true);
    expect(container.querySelector("[data-inbox-decision-notice]")?.textContent).toBe("Approved decision recorded.");
    expect(document.activeElement?.hasAttribute("data-inbox-decision-notice")).toBe(false);
    const changed = [...container.querySelectorAll("button")].find((b) => b.textContent === "Report changed record");
    if (changed) {
      await act(async () => changed.click());
      expect(onDecision).toHaveBeenLastCalledWith(
        "The approval changed. Review the refreshed record before deciding.",
        false,
      );
    }
  });

  it("says the decision once: the settled record's line replaces the click notice and takes its focus (#496)", async () => {
    api.fetchApproval.mockResolvedValue(approval);
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    api.fetchApproval.mockResolvedValue({ ...approval, status: "approved", linkage: { workspaceId: "default" } });
    const trigger = [...container.querySelectorAll("button")].find((b) => b.textContent === "Record decision")!;
    await act(async () => trigger.click());
    await settleUntil(() => Boolean(container.textContent?.includes("Decision recorded: Approved")));
    expect(container.querySelector("[data-inbox-decision-notice]")).toBeNull();
    expect(container.textContent?.match(/decision recorded/gi)).toHaveLength(1);
    expect(document.activeElement?.textContent).toContain("Decision recorded: Approved");
  });

  it("shows an Expired badge once a pending record's expiry passes", async () => {
    api.fetchApproval.mockResolvedValue({ ...approval, expiresAt: "2020-01-01T00:00:00Z" });
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    const badges = [...container.querySelectorAll("[data-tone]")].map((node) => node.textContent);
    expect(badges).toContain("Expired");
    expect(badges).not.toContain("Waiting on you");
  });

  it("prints a fixed explanation failure and keeps the server text out of the page", async () => {
    api.fetchApproval.mockResolvedValue({
      ...approval,
      explanationStatus: "failed",
      explanationError: "upstream 502 from provider-x",
    });
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Approval summary unavailable. Review the action preview before deciding.");
    // Technical details are off by default, so the raw server text is not shown at all.
    expect(container.textContent).not.toContain("upstream 502");
  });

  it("prints one failure line when no explanation loaded, and none when one did (IN-L01)", async () => {
    api.fetchApproval.mockResolvedValue({ ...approval, explanationStatus: "failed", explanationError: "timeout" });
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    expect(container.textContent?.split("Approval summary unavailable")).toHaveLength(2);
    expect(container.textContent).not.toContain("could not be generated");

    act(() => root.unmount());
    root = createRoot(container);
    client.clear();
    api.fetchApproval.mockResolvedValue({
      ...approval,
      explanationStatus: "failed",
      explanationError: "timeout",
      explanation: { summary: "Writes one memory note.", riskExplanation: "", generatedAt: approval.createdAt },
    });
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Writes one memory note.")));
    expect(container.textContent).not.toContain("Approval summary unavailable");
    expect(container.textContent).not.toContain("could not be generated");
  });

  it("presents a memory-write preview without hashes, byte counts or mid-word breaks (IN-L01)", async () => {
    const content = `The demo operator wants model choice visible.\n  [redacted]\n\n${"Long content. ".repeat(130)}End of preview.`;
    api.fetchApproval.mockResolvedValue({
      ...approval,
      kind: "tool_invoke",
      linkage: { workspaceId: "default", toolName: "memory.write", sessionId: "source-conversation" },
      explanationStatus: "failed",
      preview: {
        toolName: "memory.write",
        target: "Memory namespace: demo.goatcitadel",
        title: "Operator preference: visible proof",
        summary:
          "Approval permits this exact request to persist a memory document and indexed content. Admission is not proof of a saved document; execution and lifecycle policy still apply.",
        content,
        contentSummary: `Exact original content: 136 UTF-8 bytes; SHA-256 ${"a".repeat(64)}. Redaction does not change approved executable arguments.`,
      },
    });
    await render();
    await settleUntil(() => Boolean(container.querySelector('[aria-label="Action preview"]')));
    const preview = container.querySelector('[aria-label="Action preview"]')!;
    expect(preview.querySelector("h4")?.textContent).toBe("Save this preference to memory?");
    expect(preview.textContent).toContain("Requested from: A conversation in this workspace.");
    expect(preview.textContent).toContain("Storage target: Memory namespace: demo.goatcitadel");
    expect(preview.querySelector("details[open] pre")?.textContent).toBe(content);
    expect(container.textContent?.split(content)).toHaveLength(2);
    expect(preview.textContent).toContain("demo.goatcitadel");
    expect(preview.textContent).toContain("Content size: 136 B");
    // A decision input that shares the hash's line stays visible; only the hash clause moves.
    expect(preview.textContent).toContain("Redaction does not change approved executable arguments.");
    expect(preview.textContent).not.toContain("SHA-256");
    expect(preview.textContent).not.toContain("bytes");
    // The consequence of approving stays visible; only hashes and byte counts move to technical details.
    expect(preview.textContent).toContain("Approval permits this exact request to persist a memory document");
    expect(preview.querySelector(".break-all")).toBeNull();
  });

  it("keeps an exact memory title and body visible while the recorded digest stays in technical details", async () => {
    const digest = "a".repeat(64);
    const title = "Hash rotation";
    const content = "Rotate the access keys each quarter.";
    api.fetchApproval.mockResolvedValue({
      ...approval,
      linkage: { workspaceId: "default", toolName: "memory.write" },
      preview: {
        toolName: "memory.write",
        target: "Memory namespace: demo.goatcitadel",
        title,
        content,
        contentSummary: `Exact original content: 36 UTF-8 bytes; SHA-256 ${digest}. Redaction does not change approved executable arguments.`,
      },
    });
    let setDetails!: ReturnType<typeof useUiPreferences>["setShowTechnicalDetails"];
    function CaptureDetailsToggle() {
      setDetails = useUiPreferences().setShowTechnicalDetails;
      return null;
    }
    await act(async () =>
      root.render(
        <UiPreferencesProvider>
          <CaptureDetailsToggle />
          <QueryClientProvider client={client}>
            <InboxApprovalDetail
              item={{ ...item, title: "Linked approval", summary: "Review the current approval" }}
              workspaceId="default"
            />
          </QueryClientProvider>
        </UiPreferencesProvider>,
      ),
    );
    const preview = () => container.querySelector('[aria-label="Action preview"]')!;
    try {
      await act(async () => {
        setDetails(false);
      });
      await settleUntil(() => Boolean(preview()));
      expect(preview().textContent).toContain(content);
      expect(preview().textContent).not.toContain(digest);
      expect(preview().textContent).toContain(title);

      await act(async () => {
        setDetails(true);
      });
      const recorded = [...preview().querySelectorAll("details")].find(
        (details) => details.querySelector("summary")?.textContent === "Recorded request details",
      );
      expect(recorded?.textContent).toContain(digest);
      expect(recorded?.textContent).not.toContain(title);
    } finally {
      await act(async () => {
        setDetails(false);
      });
    }
  });

  it("says specialist evidence is loading before raising an alert, and alerts only when the read fails", async () => {
    let fail!: (cause: Error) => void;
    specialist.read.mockReset().mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    api.fetchApproval.mockResolvedValue({ ...approval, kind: "remote_worker.native_runtime" });
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Checking the specialist review")));
    const checking = [...container.querySelectorAll('[role="status"]')].find((node) =>
      node.textContent?.includes("Checking the specialist review"),
    );
    expect(checking).toBeDefined();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => fail(new Error("replay read failed")));
    await settleUntil(() => Boolean(container.querySelector('[role="alert"]')));
    expect(container.textContent).not.toContain("Checking the specialist review");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("shows the expiry and the decision disclaimer once in the inspector (IN-R04)", async () => {
    api.fetchApproval.mockResolvedValue({ ...approval, expiresAt: "2099-01-01T00:00:00Z" });
    await render();
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    const text = container.textContent ?? "";
    expect(text.split(/Expires in|Expiry:/).length - 1).toBe(1);
    // The decision bar (mocked here) carries the one "does not prove the action ran" disclaimer.
    expect(text).not.toMatch(/does not prove (the|its) action ran/);
  });
});

describe("Inbox approval detail for approvals of no workspace", () => {
  // A skill change belongs to no workspace, so the Inbox lists it in every workspace and reads it without one.
  const skillChange: ApprovalRequest = {
    approvalId: "skill-a",
    kind: "skill.lifecycle",
    riskLevel: "danger",
    status: "pending",
    payload: {},
    preview: {
      title: "Approve skill state change",
      action: "skill_state_set",
      skillId: "planner",
      state: "enabled",
      currentState: "disabled",
    },
    createdAt: "2026-10-29T10:00:00Z",
    explanationStatus: "not_requested",
  };
  const installWideItem: OperatorInboxItem = {
    ...item,
    id: "approval:skill-a",
    title: "Turn on skill planner",
    summary: "Applies to every workspace.",
    riskLevel: "danger",
    source: { workspaceId: "default", approvalId: "skill-a", installWide: true },
  };
  const renderItem = (target: OperatorInboxItem) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <InboxApprovalDetail item={target} workspaceId="default" />
        </QueryClientProvider>,
      ),
    );
  const lastActions = () =>
    actions.props.mock.lastCall?.[0] as
      | { workspaceId: string | null; reviewedInPlace?: boolean; withholdApprove?: boolean }
      | undefined;

  it("reads an install-wide approval without a workspace and decides it in place", async () => {
    api.fetchApproval.mockResolvedValue(skillChange);
    await renderItem(installWideItem);
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    expect(container.textContent).toContain("Decision controls");
    expect(api.fetchApproval).toHaveBeenCalledWith(
      "skill-a",
      expect.not.objectContaining({ workspaceId: expect.anything() }),
    );
    expect(lastActions()?.workspaceId).toBeNull();
    expect(lastActions()?.reviewedInPlace).toBe(true);
  });

  it("treats an install-wide read that returns another workspace's approval as not available", async () => {
    api.fetchApproval.mockResolvedValue({ ...skillChange, linkage: { workspaceId: "workspace-b" } });
    await renderItem(installWideItem);
    await settleUntil(() => Boolean(container.textContent?.includes("could not be found")));
    expect(container.textContent).toContain("This approval could not be found from this workspace.");
    // The record is still pending in its own workspace.
    expect(container.textContent).not.toContain("no longer waiting");
    expect(container.textContent).not.toContain("Decision controls");
    expect(actions.props).not.toHaveBeenCalled();
  });

  it("keeps the danger review step for an install-wide approval that is not a skill change", async () => {
    api.fetchApproval.mockResolvedValue({
      ...approval,
      approvalId: "skill-a",
      kind: "auth.device_access",
      riskLevel: "danger",
      preview: { title: "Allow new device access", deviceLabel: "Pixel 8", deviceType: "mobile" },
      // As the Gateway stores it: a wait run and request ids, and no workspace.
      linkage: { correlationId: "corr-1", traceId: "trace-1", durableRunId: "run-1" },
    });
    await renderItem(installWideItem);
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    expect(container.textContent).toContain("Decision controls");
    expect(lastActions()?.workspaceId).toBeNull();
    expect(lastActions()?.reviewedInPlace).toBe(false);
    expect(lastActions()?.withholdApprove).toBe(false);
  });

  it.each(["approved", "rejected"])("keeps the device identity in a %s request", async (status) => {
    api.fetchApproval.mockResolvedValue({
      ...approval,
      status,
      approvalId: "skill-a",
      kind: "auth.device_access",
      riskLevel: "danger",
      linkage: { correlationId: "corr-1", traceId: "trace-1", durableRunId: "run-1" },
      preview: {
        deviceLabel: "Pixel 8",
        deviceType: "mobile",
        platform: "Android",
        requestedIp: "192.0.2.10",
      },
    });
    await renderItem(installWideItem);
    const receipt = () => container.querySelector('[aria-label="Decided request"]');
    await settleUntil(() => Boolean(receipt()));
    for (const detail of ["Device name: Pixel 8", "Device type: Phone", "Platform: Android", "192.0.2.10"]) {
      expect(receipt()?.textContent).toContain(detail);
    }
    expect(actions.props).not.toHaveBeenCalled();
  });

  it("reads a linked approval in its workspace and keeps its review step", async () => {
    api.fetchApproval.mockResolvedValue({ ...approval, riskLevel: "danger", linkage: { workspaceId: "default" } });
    await renderItem(item);
    await settleUntil(() => Boolean(container.textContent?.includes("Decision controls")));
    expect(api.fetchApproval).toHaveBeenCalledWith("approval-a", expect.objectContaining({ workspaceId: "default" }));
    expect(lastActions()?.workspaceId).toBe("default");
    expect(lastActions()?.reviewedInPlace).toBeFalsy();
  });
});
