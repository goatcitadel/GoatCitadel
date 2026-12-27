// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  APPROVAL_EXPIRY_ACTOR_ID,
  type ApprovalRequest,
  type ChatContextCompactionPause,
  type ChatContextUsageResponse,
} from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COCKPIT_STALE_TIME_MS } from "../../data/query-client";
import { preloadCockpitDialogRuntime } from "../../ui/Dialog";
import { __resetSettingsApprovalDialogsForTests } from "../settings/SettingsApprovalDialog";
import { ChatContextFullNotice } from "./ChatContextFullNotice";
import { ChatContextUsagePanel } from "./ChatContextUsage";
import { __resetShorteningTriesForTests } from "./ChatShorteningRetry";

const chat = vi.hoisted(() => ({ fetchChatContextUsage: vi.fn(), compactChatContext: vi.fn() }));
const recovery = vi.hoisted(() => ({
  requestCompactionRecoveryApproval: vi.fn(),
  startCompactionRecovery: vi.fn(),
  repairCompactionRecord: vi.fn(),
}));
const fetchApproval = vi.hoisted(() => vi.fn());
vi.mock("@goatcitadel/mission-control-shared/api/chat", () => chat);
vi.mock("@goatcitadel/mission-control-shared/api/chat-compaction-recovery", () => ({
  ...recovery,
  COMPACTION_RECOVERY_MIN_SECONDS: 30,
}));
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({ fetchApproval }));
vi.mock("../../../features/native-routes/projects/use-project-access", () => ({
  useProjectAccess: () => ({ identity: "access-1" }),
}));
vi.mock("../inbox/ApprovalReviewSummary", () => ({ ApprovalReviewSummary: () => null }));
vi.mock("../inbox/ApprovalDecisionBar", () => ({
  ApprovalDecisionBar: ({ approval, onResolved }: { approval: ApprovalRequest; onResolved: (m: string) => void }) => (
    <>
      <button type="button" onClick={() => (decide(approval.approvalId, "approved"), onResolved("Approved."))}>
        Approve once
      </button>
      <button type="button" onClick={() => (decide(approval.approvalId, "rejected"), onResolved("Denied."))}>
        Deny
      </button>
    </>
  ),
}));

const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();
let approvals: Map<string, ApprovalRequest>;
/** The Gateway's record of a decision, made in the dialog or anywhere else. */
function decide(approvalId: string, status: ApprovalRequest["status"], resolvedBy = "operator") {
  approvals.set(approvalId, { ...approvals.get(approvalId)!, status, resolvedBy, resolvedAt: minutes(0) });
}
function askFor(approvalId: string, title: string) {
  const approval = {
    approvalId,
    kind: "chat_compaction_breaker_recovery",
    riskLevel: "danger",
    status: "pending",
    payload: {
      sessionId: "s1",
      dimensionHash: "sha256:dimension",
      actionKind: "force",
      expectedBreakerRevision: 4,
      reason: "Try again with the reviewed settings.",
    },
    preview: { title },
    linkage: { sessionId: "s1", workspaceId: "workspace-a" },
    createdAt: minutes(0),
    expiresAt: minutes(5),
    explanationStatus: "not_requested",
  } as unknown as ApprovalRequest;
  approvals.set(approvalId, approval);
  return { approval, approvalBindingHash: "sha256:binding" };
}

const tripped = (overrides: Partial<ChatContextCompactionPause> = {}): ChatContextCompactionPause => ({
  actionKind: "force",
  lastOutcome: "no_progress",
  dimensionHash: "sha256:dimension",
  breakerRevision: 4,
  ...overrides,
});
const usage = (overrides: Partial<ChatContextUsageResponse>): ChatContextUsageResponse => ({
  sessionId: "s1",
  usage: { usedTokens: 156_000, contextWindowTokens: 200_000, providerReported: true },
  compaction: "paused",
  ...overrides,
});
const active = (overrides: { turnId?: string; historicalReadOnly?: boolean } = {}) =>
  ({
    selectedSessionId: "s1",
    historicalReadOnly: overrides.historicalReadOnly ?? false,
    thread: {
      turns: [{ turnId: overrides.turnId ?? "t1", branch: { isSelectedPath: true }, trace: { status: "completed" } }],
    },
  }) as unknown as MissionThreadedActiveSessionSurfaceProps;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeAll(async () => void (await preloadCockpitDialogRuntime()));
beforeEach(() => {
  approvals = new Map();
  __resetSettingsApprovalDialogsForTests();
  __resetShorteningTriesForTests();
  chat.fetchChatContextUsage.mockReset().mockResolvedValue(usage({ pause: tripped() }));
  recovery.requestCompactionRecoveryApproval
    .mockReset()
    .mockImplementation(async () => askFor("approval-1", "Try shortening this conversation again?"));
  recovery.startCompactionRecovery
    .mockReset()
    .mockImplementation(async () => ({ actionId: "action-1", status: "pending", expiresAt: minutes(5) }));
  recovery.repairCompactionRecord.mockReset();
  fetchApproval.mockReset().mockImplementation(async (approvalId: string) => approvals.get(approvalId));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: COCKPIT_STALE_TIME_MS } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

const settle = async () => {
  for (let tick = 0; tick < 8; tick += 1)
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
};
async function render(Component: typeof ChatContextUsagePanel = ChatContextUsagePanel, value = active()) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Component active={value} sessionId="s1" />
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const buttons = (label: string) =>
  [...document.body.querySelectorAll("button")].filter((element) => element.textContent?.trim() === label);
const button = (label: string) => buttons(label)[0];
const dialog = () => document.body.querySelector('[role="dialog"]');
async function press(target: string | HTMLElement) {
  const element = typeof target === "string" ? button(target)! : target;
  element.focus();
  await act(async () => element.click());
  await settle();
}
/** Waits until the page has read a waiting approval once more. */
const nextCheck = async () => {
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 2_300))));
  await settle();
};
const closeDialog = () => press(dialog()!.querySelector<HTMLElement>('[aria-label="Close dialog"]')!);

describe("a conversation whose shortening is paused", () => {
  it.each([
    ["no_progress", "the last attempts made no usable summary of the older messages"],
    ["fallback", "the last attempts made only a rough summary of the older messages"],
    ["ineffective", "the last attempts freed too little space"],
  ] as const)("says why after %s, and that nothing is deleted", async (lastOutcome, reason) => {
    chat.fetchChatContextUsage.mockResolvedValue(usage({ pause: tripped({ lastOutcome }) }));
    await render();
    expect(container.textContent).toContain(`Shortening is paused here because ${reason}.`);
    expect(container.textContent).toContain("Nothing is deleted");
    expect(button("Try shortening again")).toBeDefined();
  });

  it("starts the next try by itself after one Approve, and says when it happens", async () => {
    await render();
    await press("Try shortening again");
    expect(recovery.requestCompactionRecoveryApproval).toHaveBeenCalledWith("s1", tripped());
    expect(dialog()?.textContent).toContain("Try shortening this conversation again?");
    expect(recovery.startCompactionRecovery).not.toHaveBeenCalled();

    const retryUntil = minutes(5);
    chat.fetchChatContextUsage.mockResolvedValue(usage({ compaction: "requested", retryUntil }));
    await press("Approve once");
    expect(dialog()).toBeNull();
    expect(recovery.startCompactionRecovery).toHaveBeenCalledExactlyOnceWith("s1", tripped(), "approval-1", undefined);
    expect(button("Try shortening again")).toBeUndefined();
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
      Date.parse(retryUntil),
    );
    expect(document.activeElement?.textContent).toBe(
      `Your next message shortens the older ones first. Send it before ${time}.`,
    );
  });

  it("moves focus to what happens next when the sheet around it took focus from the closing approval", async () => {
    container.tabIndex = -1;
    await render();
    await press("Try shortening again");
    let start: (action: object) => void = () => {};
    recovery.startCompactionRecovery.mockReturnValue(new Promise((resolve) => (start = resolve)));
    chat.fetchChatContextUsage.mockResolvedValue(usage({ compaction: "requested", retryUntil: minutes(5) }));
    await press("Approve once");
    container.focus();
    start({ actionId: "action-1", status: "pending", expiresAt: minutes(5) });
    await settle();
    expect(document.activeElement?.textContent).toMatch(/^Your next message shortens/);
  });

  it("sets a damaged record aside first, then asks for the try in the same place", async () => {
    const damaged = tripped({ actionKind: "repair", lastOutcome: "unverified", breakerRevision: 7 });
    chat.fetchChatContextUsage.mockResolvedValue(usage({ pause: damaged }));
    recovery.requestCompactionRecoveryApproval.mockImplementation(async (_session, pause) =>
      pause.actionKind === "repair" ? askFor("repair-1", "Set it aside?") : askFor("force-1", "Try again?"),
    );
    recovery.repairCompactionRecord.mockResolvedValue({ breaker: { status: "tripped", revision: 8 } });
    await render();
    expect(container.textContent).toContain("GoatCitadel's record of earlier shortening is damaged");
    expect(container.textContent).toContain("two approvals");

    await press("Try shortening again");
    expect(dialog()?.textContent).toContain("Set it aside?");
    await press("Approve once");
    expect(recovery.repairCompactionRecord).toHaveBeenCalledWith("s1", "action-1");
    expect(dialog()?.textContent).toContain("Try again?");
    expect(recovery.requestCompactionRecoveryApproval).toHaveBeenLastCalledWith("s1", {
      ...damaged,
      actionKind: "force",
      breakerRevision: 8,
    });
    chat.fetchChatContextUsage.mockResolvedValue(usage({ compaction: "requested", retryUntil: minutes(5) }));
    await press("Approve once");
    expect(recovery.startCompactionRecovery).toHaveBeenLastCalledWith(
      "s1",
      expect.objectContaining({ actionKind: "force", breakerRevision: 8 }),
      "force-1",
      undefined,
    );
    expect(container.textContent).toContain("Your next message shortens the older ones first.");
  });

  it("changes nothing after a denial, and offers the button again", async () => {
    await render();
    await press("Try shortening again");
    await press("Deny");
    expect(recovery.startCompactionRecovery).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The new try was denied, so shortening stays paused.",
    );
    expect(document.activeElement).toBe(button("Try shortening again"));
  });

  it("says that the approval ran out when nobody decided in time", async () => {
    await render();
    await press("Try shortening again");
    expect(dialog()).not.toBeNull();
    decide("approval-1", "rejected", APPROVAL_EXPIRY_ACTOR_ID);
    await nextCheck();
    expect(dialog()).toBeNull();
    expect(recovery.startCompactionRecovery).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The approval ran out");
    expect(button("Try shortening again")).toBeDefined();
  });

  it("stops waiting after the approval's own time, even if nobody marks it as over", async () => {
    const asked = askFor("approval-1", "Try shortening this conversation again?");
    asked.approval.expiresAt = new Date(Date.parse(asked.approval.createdAt) + 1_000).toISOString();
    recovery.requestCompactionRecoveryApproval.mockResolvedValue(asked);
    await render();
    await press("Try shortening again");
    await nextCheck();
    expect(dialog()).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The approval ran out");
  });

  it("goes by the Gateway's clock where this computer's is wrong", async () => {
    const asked = askFor("approval-1", "Try shortening this conversation again?");
    Object.assign(asked.approval, { createdAt: minutes(-60), expiresAt: minutes(-55) });
    recovery.requestCompactionRecoveryApproval.mockResolvedValue(asked);
    await render();
    await press("Try shortening again");
    await nextCheck();
    expect(dialog()).not.toBeNull();
    approvals.set("approval-1", { ...asked.approval, status: "approved", resolvedAt: minutes(-59) });
    await nextCheck();
    expect(recovery.startCompactionRecovery).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("runs the try when it was approved somewhere else, such as Inbox", async () => {
    await render();
    await press("Try shortening again");
    chat.fetchChatContextUsage.mockResolvedValue(usage({ compaction: "requested", retryUntil: minutes(5) }));
    decide("approval-1", "approved");
    await nextCheck();
    expect(recovery.startCompactionRecovery).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Your next message shortens the older ones first.");
  });

  // The second one is a conversation that got another answer while the approval was waiting.
  it.each(["t1", "t2"])(
    "shows the try that was started, also when the state can't be read again (%s)",
    async (turnId) => {
      await render();
      await press("Try shortening again");
      await render(undefined, active({ turnId }));
      chat.fetchChatContextUsage.mockRejectedValue(new Error("offline"));
      await press("Approve once");
      expect(container.textContent).toContain("Your next message shortens the older ones first.");
      expect(container.textContent).toContain("GoatCitadel couldn't read this again, so it may be out of date.");
      expect(container.textContent).not.toContain("ran out");
    },
  );

  it("says so when the Gateway refuses the approved try", async () => {
    recovery.startCompactionRecovery.mockResolvedValue({
      actionId: "action-1",
      status: "rejected",
      rejectionReason: "Denied by deny-wins policy",
    });
    await render();
    await press("Try shortening again");
    await press("Approve once");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "GoatCitadel refused the new try, so shortening stays paused.",
    );
    expect(button("Try shortening again")).toBeDefined();
  });

  it("reads the pause again when it changed before the approval could be asked for", async () => {
    recovery.requestCompactionRecoveryApproval.mockRejectedValue(new Error("offline"));
    await render();
    await press("Try shortening again");
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(chat.fetchChatContextUsage).toHaveBeenCalledTimes(2);
  });

  it("offers no try in a conversation that can only be read", async () => {
    await render(ChatContextUsagePanel, active({ historicalReadOnly: true }));
    expect(container.textContent).toContain("Shortening is paused here");
    expect(container.querySelector("button")).toBeNull();
  });

  it("offers the same above the message box once the conversation is getting full", async () => {
    await render(ChatContextFullNotice);
    expect(container.textContent).toContain("This conversation is about 78% full.");
    expect(container.textContent).toContain("made no usable summary");
    expect(button("Try shortening again")).toBeDefined();
  });
});

describe("a try that waits for its approval", () => {
  const Both: typeof ChatContextUsagePanel = (props) => (
    <>
      <ChatContextFullNotice {...props} />
      <ChatContextUsagePanel {...props} />
    </>
  );
  const approveWith = async (label: string | HTMLElement) => {
    await press(label);
    chat.fetchChatContextUsage.mockResolvedValue(usage({ compaction: "requested", retryUntil: minutes(5) }));
    await press("Approve once");
    expect(recovery.requestCompactionRecoveryApproval).toHaveBeenCalledTimes(1);
    expect(recovery.startCompactionRecovery).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Your next message shortens the older ones first.");
  };

  it("is the same one above the message box and in Chat details", async () => {
    await render(Both);
    expect(buttons("Try shortening again")).toHaveLength(2);
    await press(buttons("Try shortening again")[1]!);
    await closeDialog();
    expect(button("Try shortening again")).toBeUndefined();
    expect(buttons("Waiting for approval…")).toHaveLength(2);
    await approveWith(buttons("Review approval")[0]!);
    expect(button("Review approval")).toBeUndefined();
    // The buttons that were used are gone, so focus is on the line in the place where they were.
    expect(document.activeElement?.textContent).toContain("about 78% full. Your next message shortens");
  });

  it("opens where it was asked for, and leaves focus there", async () => {
    await render(Both);
    await approveWith(buttons("Try shortening again")[1]!);
    expect(document.activeElement?.textContent).toMatch(/^Your next message shortens/);
  });

  it("is still there when the operator comes back to the conversation", async () => {
    await render();
    await press("Try shortening again");
    await closeDialog();
    act(() => root.unmount());
    root = createRoot(container);
    await render();
    expect(button("Try shortening again")).toBeUndefined();
    expect(dialog()).toBeNull();
    await approveWith("Review approval");
    expect(document.activeElement?.textContent).toMatch(/^Your next message shortens/);
  });

  describe("and was asked for before the page was loaded", () => {
    const requested = () => usage({ compaction: "requested", retryUntil: minutes(5) });
    beforeEach(() => {
      askFor("approval-0", "Try shortening this conversation again?");
      chat.fetchChatContextUsage.mockResolvedValue(usage({ pause: tripped({ approvalId: "approval-0" }) }));
    });
    afterEach(() => expect(recovery.requestCompactionRecoveryApproval).not.toHaveBeenCalled());

    it("goes on with that approval once, and doesn't open it unasked", async () => {
      await render(Both);
      expect(dialog()).toBeNull();
      expect(buttons("Waiting for approval…")).toHaveLength(2);
      await press(buttons("Review approval")[0]!);
      chat.fetchChatContextUsage.mockResolvedValue(requested());
      await press("Approve once");
      expect(recovery.startCompactionRecovery).toHaveBeenCalledTimes(1);
      expect(recovery.startCompactionRecovery.mock.calls[0]!.slice(2)).toEqual([
        "approval-0",
        "Try again with the reviewed settings.",
      ]);
      expect(container.textContent).toContain("Your next message shortens the older ones first.");
    });

    it("starts the try when it was approved in the meantime", async () => {
      decide("approval-0", "approved");
      recovery.startCompactionRecovery.mockImplementation(async () => {
        chat.fetchChatContextUsage.mockResolvedValue(requested());
        return { actionId: "action-1", status: "pending", expiresAt: minutes(5) };
      });
      await render(Both);
      expect(recovery.startCompactionRecovery).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Your next message shortens the older ones first.");
    });

    it("does not start an adopted approval for a different breaker revision", async () => {
      approvals.get("approval-0")!.payload.expectedBreakerRevision = 3;
      decide("approval-0", "approved");
      await render();
      expect(recovery.startCompactionRecovery).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("does not match");
    });

    it("uses the Gateway clock for an adopted approval when subsequent reads fail", async () => {
      const approval = approvals.get("approval-0")!;
      Object.assign(approval, {
        createdAt: minutes(55),
        observedAt: minutes(60),
        expiresAt: new Date(Date.parse(minutes(60)) + 250).toISOString(),
      });
      fetchApproval.mockResolvedValueOnce(approval).mockRejectedValue(new Error("Gateway unavailable"));
      await render();
      await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("approval ran out"),
      );
      expect(recovery.startCompactionRecovery).not.toHaveBeenCalled();
    });

    it("does not try by itself again after GoatCitadel refused it", async () => {
      decide("approval-0", "approved");
      recovery.startCompactionRecovery.mockResolvedValue({ actionId: "action-1", status: "rejected" });
      await render(Both);
      expect(recovery.startCompactionRecovery).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("GoatCitadel refused the new try");
      expect(buttons("Try shortening again")).toHaveLength(2);
    });

    it("says nothing is wrong when another window started the try first", async () => {
      decide("approval-0", "approved");
      recovery.startCompactionRecovery.mockImplementation(async () => {
        chat.fetchChatContextUsage.mockResolvedValue(requested());
        throw new Error("A pending compaction breaker action already exists");
      });
      await render();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toContain("Your next message shortens the older ones first.");
    });

    it("leaves a conversation that can only be read alone", async () => {
      decide("approval-0", "approved");
      await render(ChatContextUsagePanel, active({ historicalReadOnly: true }));
      expect(recovery.startCompactionRecovery).not.toHaveBeenCalled();
    });
  });
});

describe("what became of an approved try", () => {
  async function approveTry(retryUntil = minutes(5)) {
    await render();
    await press("Try shortening again");
    chat.fetchChatContextUsage.mockResolvedValue(usage({ compaction: "requested", retryUntil }));
    await press("Approve once");
  }

  async function pausedAgain(pause: Partial<ChatContextCompactionPause>) {
    chat.fetchChatContextUsage.mockResolvedValue(usage({ pause: tripped(pause) }));
    await render(ChatContextUsagePanel, active({ turnId: "t2" }));
  }

  it("says that it didn't help when it made no usable summary", async () => {
    await approveTry();
    await pausedAgain({ breakerRevision: 5, lastOutcome: "no_progress" });
    expect(container.textContent).toContain("The try you approved didn't help.");
    expect(button("Try shortening again")).toBeDefined();
  });

  it("says that it didn't help when the message after it shows that it freed too little", async () => {
    await approveTry();
    await pausedAgain({ breakerRevision: 6, lastOutcome: "ineffective" });
    expect(container.textContent).toContain("The try you approved didn't help.");
  });

  it.each([
    ["a pause that came later", { breakerRevision: 9 }],
    ["a pause for other tools, where the try had no part", { dimensionHash: "sha256:other", breakerRevision: 5 }],
    ["a record that was damaged and set aside before the try", { breakerRevision: 6, lastOutcome: "unverified" }],
  ] as const)("does not blame that try for %s", async (_name, pause) => {
    await approveTry();
    await pausedAgain(pause);
    expect(container.textContent).not.toContain("The try you approved");
  });

  describe("whose time is over", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
    afterEach(() => void vi.useRealTimers());
    const wait = async (seconds: number) => {
      await act(async () => void vi.advanceTimersByTime(seconds * 1_000));
      await settle();
    };

    // The second one is a computer whose clock is an hour behind the Gateway's.
    it.each([-1, 60])("keeps looking until it knows that no message used it (%i minutes left here)", async (left) => {
      await approveTry(minutes(left));
      chat.fetchChatContextUsage
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue(usage({ pause: tripped() }));
      await wait(31);
      expect(container.textContent).toContain("Your next message shortens the older ones first.");
      expect(container.textContent).toContain("so it may be out of date.");
      await wait(31);
      expect(container.textContent).toContain("The approved try ran out before a message used it.");
      expect(container.textContent).not.toContain("out of date");
      expect(button("Try shortening again")).toBeDefined();
      chat.fetchChatContextUsage.mockClear();
      await wait(120);
      expect(chat.fetchChatContextUsage).not.toHaveBeenCalled();
    });
  });
});
