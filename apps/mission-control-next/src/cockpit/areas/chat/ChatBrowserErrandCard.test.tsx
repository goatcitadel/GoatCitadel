// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserErrandStatus } from "@goatcitadel/mission-control-shared/api/browser-errands";
import { ChatBrowserErrandCard, errandPollInterval } from "./ChatBrowserErrandCard";
import { liveStepCopy } from "./browser-errand-step";

const api = vi.hoisted(() => ({
  fetchBrowserErrandStatus: vi.fn(),
  stopBrowserErrand: vi.fn(),
  finishBrowserErrand: vi.fn(),
  continueBrowserResearch: vi.fn(),
  canContinueBrowserResearch: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/browser-errands", () => ({
  fetchBrowserErrandStatus: api.fetchBrowserErrandStatus,
  stopBrowserErrand: api.stopBrowserErrand,
  finishBrowserErrand: api.finishBrowserErrand,
  continueBrowserResearch: api.continueBrowserResearch,
  canContinueBrowserResearch: api.canContinueBrowserResearch,
}));
// The remote hand-over has its own tests; here it stands in with the same button and a bare panel.
vi.mock("./ChatBrowserErrandRemote", async () => {
  const { useEffect, useState } = await import("react");
  return {
    ChatBrowserErrandRemote: ({ errandId, onOpenChange }: { errandId: string; onOpenChange(open: boolean): void }) => {
      const [open, setOpen] = useState(false);
      useEffect(() => onOpenChange(open), [open, onOpenChange]);
      return open ? (
        <div data-testid="remote-panel" data-errand={errandId}>
          <button type="button" onClick={() => setOpen(false)}>
            Close
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => setOpen(true)}>
          Clear it here
        </button>
      );
    },
  };
});
// The image fetch is the shared AttachmentImage's; these tests cover which attachment the card asks for.
vi.mock("../../ui/AttachmentImage", () => ({
  AttachmentImage: ({ attachmentId, alt }: { attachmentId: string; alt: string }) => (
    <img data-attachment={attachmentId} alt={alt} />
  ),
}));

const running: BrowserErrandStatus = {
  errandId: "errand-1",
  toolRunId: "run-1",
  state: "running",
  stepCount: 3,
  stepText: "Searching for flights",
  thumbnailAttachmentId: "thumb-1",
  modelRequests: 4,
};
const finished: BrowserErrandStatus = {
  ...running,
  state: "finished",
  stepText: "",
  thumbnailAttachmentId: undefined,
  finalAttachmentId: "final-1",
  modelRequests: 7,
  outcome: "done",
  summary: "Found the cheapest flight.",
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

async function mount(
  props: {
    fallback?: Record<string, unknown>;
    toolRunOpen?: boolean;
    onApprovalWaiting?: () => void;
    shownApprovalId?: () => string | undefined;
  } = {},
) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ChatBrowserErrandCard
          toolRunId="run-1"
          sessionId="session"
          fallbackResult={props.fallback}
          toolRunOpen={props.toolRunOpen}
          onApprovalWaiting={props.onApprovalWaiting}
          shownApprovalId={props.shownApprovalId}
        />
      </QueryClientProvider>,
    ),
  );
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const buttons = () => [...container.querySelectorAll("button")];

describe("ChatBrowserErrandCard", () => {
  const research = {
    version: 1,
    stepLimit: 75,
    pages: 4,
    searches: 2,
    findings: [{ subject: "Box", source: "store.example", fact: "In stock", price: 45, currency: "USD" }],
  };
  it("keeps polled research quiet and associates failures with the affected controls", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue({
      ...running,
      research: { ...research, reason: "Added 15 steps for new findings.", saveFailed: true },
    });
    api.finishBrowserErrand.mockRejectedValue(new Error("Finish failed"));
    await mount({ toolRunOpen: true });
    await vi.waitFor(() => expect(container.textContent).toContain("Added 15 steps"));
    const description = (element: HTMLElement) =>
      document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(description(container.querySelector("summary")!)).toContain("could not be saved");
    const finish = buttons().find((button) => button.textContent === "Finish with current results")!;
    finish.focus();
    await act(async () => finish.click());
    await vi.waitFor(() => expect(description(finish)).toBeTruthy());
    expect(document.activeElement).toBe(finish);
    expect(container.querySelector("[aria-live], [role=status], [role=alert]")).toBeNull();
  });
  it("can finish without invoking Stop", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue({ ...running, research });
    await mount({ toolRunOpen: true });
    await vi.waitFor(() => expect(container.textContent).toContain("Finish with current results"));
    await act(async () =>
      buttons()
        .find((b) => b.textContent === "Finish with current results")!
        .click(),
    );
    expect(api.finishBrowserErrand).toHaveBeenCalledWith("errand-1");
    expect(api.stopBrowserErrand).not.toHaveBeenCalled();
  });
  it("reads partial findings from a saved result and requests fresh research", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue(null);
    api.canContinueBrowserResearch.mockResolvedValue(true);
    await mount({ fallback: { outcome: "time_limit", research: { ...research, partial: true } } });
    await vi.waitFor(() => expect(container.textContent).toContain("Continue research"));
    await vi.waitFor(() => expect(container.textContent).toContain("Partial results"));
    expect(container.textContent).toContain("Shipping unknown");
    await act(async () =>
      buttons()
        .find((b) => b.textContent === "Continue research")!
        .click(),
    );
    expect(api.continueBrowserResearch).toHaveBeenCalledWith("session", "run-1");
  });

  it("writes a symbol before its amount and a currency code with a space", async () => {
    const lamp = { subject: "Lamp", source: "store.example", seller: "Store", fact: "In stock", price: 22.5 };
    const dollars = { ...lamp, currency: "$", shipping: 4, subtotal: 26.5 };
    api.fetchBrowserErrandStatus.mockResolvedValue({
      ...finished,
      research: { ...research, best: dollars, findings: [dollars, { ...lamp, currency: "EUR", fees: 1 }] },
    });
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Best observed subtotal · $26.50"));
    expect(container.textContent).toContain("In stock · $22.50 · Shipping $4.00");
    expect(container.textContent).toContain("In stock · EUR 22.50 · Shipping unknown · Fees EUR 1.00");
  });
  it("tells you to clear a bot check here or in the browser window, keeping Stop and the latest picture", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue({
      ...running,
      state: "waiting_on_you",
      handOverReason: "bot_check",
    });
    await mount({ toolRunOpen: true });
    await vi.waitFor(() => expect(container.textContent).toContain("check you're a person"));
    expect(container.textContent).not.toContain("Waiting for your decision");
    await vi.waitFor(() => expect(buttons().map((button) => button.textContent)).toEqual(["Stop", "Clear it here"]));
    expect(container.querySelector("img")?.getAttribute("data-attachment")).toBe("thumb-1");
  });

  it("opens the remote panel in place of the picture and closes it again", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue({
      ...running,
      state: "waiting_on_you",
      handOverReason: "bot_check",
    });
    await mount({ toolRunOpen: true });
    await vi.waitFor(() => expect(container.textContent).toContain("Clear it here"));
    await act(async () =>
      buttons()
        .find((b) => b.textContent === "Clear it here")!
        .click(),
    );
    const panel = container.querySelector("[data-testid=remote-panel]");
    expect(panel?.getAttribute("data-errand")).toBe("errand-1");
    expect(container.querySelector("img")).toBeNull();
    expect(buttons().map((button) => button.textContent)).not.toContain("Clear it here");
    await act(async () =>
      buttons()
        .find((b) => b.textContent === "Close")!
        .click(),
    );
    expect(container.querySelector("[data-testid=remote-panel]")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("data-attachment")).toBe("thumb-1");
  });

  it.each([
    ["a sign-in pause", { state: "waiting_on_you", handOverReason: "sign_in" }],
    ["a step approval", { state: "waiting_on_you", pendingApprovalId: "approval-1" }],
    ["a running errand", { state: "running" }],
  ] as const)("offers no remote panel during %s", async (_label, patch) => {
    api.fetchBrowserErrandStatus.mockResolvedValue({ ...running, ...patch });
    await mount({ toolRunOpen: true });
    await vi.waitFor(() => expect(buttons().map((button) => button.textContent)).toContain("Stop"));
    expect(container.textContent).not.toContain("Clear it here");
  });

  it("asks Chat to re-read its approvals once for each step approval the errand waits on", async () => {
    const onApprovalWaiting = vi.fn();
    const waiting = (pendingApprovalId?: string): BrowserErrandStatus => ({
      ...running,
      state: "waiting_on_you",
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
    });
    api.fetchBrowserErrandStatus.mockResolvedValue(running);
    await mount({ onApprovalWaiting, toolRunOpen: true });
    await vi.waitFor(() => expect(container.textContent).toContain("Searching for flights"));
    expect(onApprovalWaiting).not.toHaveBeenCalled();
    const show = async (status: BrowserErrandStatus) => {
      api.fetchBrowserErrandStatus.mockResolvedValue(status);
      await act(async () => client.refetchQueries());
      await vi.waitFor(() => expect(client.getQueryData(["browser-errands", "status", "run-1"])).toEqual(status));
      // Let the card render the new status and run its effects.
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    };
    await show(waiting("approval-1"));
    await show(waiting("approval-1"));
    expect(onApprovalWaiting).toHaveBeenCalledTimes(1);
    await show(waiting("approval-2"));
    await vi.waitFor(() => expect(onApprovalWaiting).toHaveBeenCalledTimes(2));
    // Back to running, then a hand-over wait with no approval: nothing to show in Chat.
    await show(running);
    await show(waiting());
    expect(onApprovalWaiting).toHaveBeenCalledTimes(2);
  });

  it("keeps asking Chat to re-read now and then until it shows the waiting step approval, in case a read failed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const onApprovalWaiting = vi.fn();
    const shown: { current?: string } = {};
    api.fetchBrowserErrandStatus.mockResolvedValue({
      ...running,
      state: "waiting_on_you",
      pendingApprovalId: "approval-1",
    });
    await mount({ onApprovalWaiting, toolRunOpen: true, shownApprovalId: () => shown.current });
    await vi.waitFor(() => expect(onApprovalWaiting).toHaveBeenCalledTimes(1));
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(onApprovalWaiting).toHaveBeenCalledTimes(2);
    // Chat now shows it: no more re-reads.
    shown.current = "approval-1";
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(onApprovalWaiting).toHaveBeenCalledTimes(2);
    api.fetchBrowserErrandStatus.mockResolvedValue(running);
    await act(async () => client.refetchQueries());
    await vi.waitFor(() => expect(container.textContent).toContain("Searching for flights"));
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(onApprovalWaiting).toHaveBeenCalledTimes(2);
  });

  it("stops announcing a cached approval when a failed read is superseded by a finished tool result", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const onApprovalWaiting = vi.fn();
    api.fetchBrowserErrandStatus.mockResolvedValue({
      ...running,
      state: "waiting_on_you",
      pendingApprovalId: "approval-1",
    });
    await mount({ onApprovalWaiting, toolRunOpen: true });
    await vi.waitFor(() => expect(onApprovalWaiting).toHaveBeenCalledTimes(1));
    api.fetchBrowserErrandStatus.mockRejectedValue(new Error("Gateway unavailable"));
    await act(async () => client.refetchQueries());
    await vi.waitFor(() => expect(container.querySelector(".text-status-failed")).not.toBeNull());
    await mount({ onApprovalWaiting, fallback: { outcome: "done", summary: "Errand completed." } });
    await vi.waitFor(() => expect(container.textContent).toContain("Errand completed."));
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(onApprovalWaiting).toHaveBeenCalledTimes(1);
  });

  it("shows step text and Stop while running", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue(running);
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Searching for flights"));
    expect(container.textContent).toContain("Running");
    expect(container.textContent).toContain("Step 3");
    expect(container.querySelector("img")?.getAttribute("data-attachment")).toBe("thumb-1");
    expect(buttons().some((button) => button.textContent === "Stop")).toBe(true);
    expect(container.textContent).not.toContain("errand-1");
    expect(container.textContent).not.toContain("waiting_on_you");
  });

  it("stops polling when finished and shows the final screenshot", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchBrowserErrandStatus.mockResolvedValueOnce(running).mockResolvedValue(finished);
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Searching for flights"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Found the cheapest flight."));
    expect(container.textContent).toContain("Done");
    expect(container.textContent).toContain("7 model requests");
    expect(container.querySelector("img")?.getAttribute("data-attachment")).toBe("final-1");
    expect(buttons().some((button) => button.textContent === "Stop")).toBe(false);
    const calls = api.fetchBrowserErrandStatus.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(api.fetchBrowserErrandStatus.mock.calls.length).toBe(calls);
  });

  it("Stop calls stopBrowserErrand", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue(running);
    api.stopBrowserErrand.mockResolvedValue({ stopped: true });
    await mount();
    await vi.waitFor(() => expect(buttons().some((button) => button.textContent === "Stop")).toBe(true));
    await act(async () =>
      buttons()
        .find((button) => button.textContent === "Stop")!
        .click(),
    );
    expect(api.stopBrowserErrand).toHaveBeenCalledWith("errand-1");
  });

  it("uses the tool result when the Gateway no longer holds the errand", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue(null);
    await mount({
      fallback: {
        outcome: "declined",
        summary: "You declined the step.",
        steps: 2,
        modelRequests: 1,
        finalScreenshotAttachmentId: "final-9",
      },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("You declined the step."));
    expect(container.textContent).toContain("Cancelled");
    expect(container.textContent).toContain("1 model request");
    expect(container.querySelector("img")?.getAttribute("data-attachment")).toBe("final-9");
    expect(container.textContent).not.toContain("declined\n");
  });

  it("labels waiting and paused states with the shared vocabulary", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue({ ...running, state: "taken_over" });
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Paused"));
    expect(container.textContent).not.toContain("taken_over");
  });

  it("keeps the polled step text out of live regions", async () => {
    api.fetchBrowserErrandStatus.mockResolvedValue(running);
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Searching for flights"));
    const step = [...container.querySelectorAll("p")].find((p) => p.textContent === "Searching for flights");
    expect(step).toBeDefined();
    expect(container.querySelector("[aria-live], [role=status], [role=alert]")).toBeNull();
  });

  it("backs off while reads fail and stops once the tool run has closed", () => {
    const failing = (consecutiveFailures: number, toolRunOpen: boolean) =>
      errandPollInterval({ data: undefined, status: "error", consecutiveFailures, toolRunOpen });
    expect(failing(1, true)).toBe(4_000);
    expect(failing(2, true)).toBe(8_000);
    expect(failing(10, true)).toBe(30_000);
    expect(failing(1, false)).toBe(false);
    expect(errandPollInterval({ data: running, status: "success", consecutiveFailures: 0, toolRunOpen: true })).toBe(
      2_000,
    );
    expect(errandPollInterval({ data: finished, status: "success", consecutiveFailures: 0, toolRunOpen: true })).toBe(
      false,
    );
  });

  it("backs off across consecutive failed polls and starts over after a good one", async () => {
    vi.useFakeTimers();
    const fail = () => Promise.reject(new Error("Gateway unavailable"));
    api.fetchBrowserErrandStatus
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce(running)
      .mockImplementationOnce(fail)
      .mockResolvedValue(running);
    await mount({ toolRunOpen: true });
    let elapsed = 0;
    const callsAt = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms - elapsed);
      });
      elapsed = ms;
      return api.fetchBrowserErrandStatus.mock.calls.length;
    };
    expect(await callsAt(0)).toBe(1);
    // Reads at 0 s (fails), 4 s (fails), 12 s (fails), 28 s (good), 30 s (fails), 34 s: the count restarts after 28 s.
    const expected: Array<[number, number]> = [
      [3_900, 1],
      [4_100, 2],
      [11_900, 2],
      [12_100, 3],
      [27_900, 3],
      [28_100, 4],
      [29_900, 4],
      [30_100, 5],
      [33_900, 5],
      [34_100, 6],
    ];
    for (const [at, calls] of expected) {
      expect(await callsAt(at), `reads by ${at} ms`).toBe(calls);
    }
  });

  it("shows the read error, then the tool run's result, instead of a stale Running after a failed read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchBrowserErrandStatus.mockResolvedValueOnce(running).mockRejectedValue(new Error("Gateway unavailable"));
    await mount({ toolRunOpen: true });
    await vi.waitFor(() => expect(container.textContent).toContain("Searching for flights"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await vi.waitFor(() => expect(container.querySelector("p.text-status-failed")).not.toBeNull());
    expect(container.textContent).not.toContain("Searching for flights");
    api.stopBrowserErrand.mockResolvedValue({ stopped: true });
    const stopButton = buttons().find((button) => button.textContent === "Stop");
    expect(stopButton).toBeDefined();
    await act(async () => stopButton!.click());
    expect(api.stopBrowserErrand).toHaveBeenCalledWith("errand-1");
    await mount({ fallback: { outcome: "done", summary: "Found the cheapest flight.", steps: 5 } });
    await vi.waitFor(() => expect(container.textContent).toContain("Found the cheapest flight."));
    expect(container.textContent).toContain("Done");
    expect(buttons().some((button) => button.textContent === "Stop")).toBe(false);
    expect(container.querySelector("p.text-status-failed")).toBeNull();
  });

  it("stops asking after a failed read when the tool run is closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.fetchBrowserErrandStatus.mockRejectedValue(new Error("Gateway unavailable"));
    await mount();
    await vi.waitFor(() => expect(container.querySelector("p.text-status-failed")).not.toBeNull());
    const calls = api.fetchBrowserErrandStatus.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(api.fetchBrowserErrandStatus.mock.calls.length).toBe(calls);
  });
});

describe("liveStepCopy", () => {
  const base: BrowserErrandStatus = {
    errandId: "errand-1",
    toolRunId: "tool-run-1",
    state: "running",
    stepCount: 2,
    stepText: "Opening the shop",
    modelRequests: 2,
  };

  it("tells you to clear a bot check here or in the browser window rather than waiting for a decision", () => {
    const copy = liveStepCopy({ ...base, state: "waiting_on_you", handOverReason: "bot_check" });
    expect(copy).toContain("check you're a person");
    expect(copy).toContain("Clear it here or in the browser window");
    expect(copy).toContain("hand it back");
    expect(copy).not.toContain("decision");
  });

  it("tells you to sign in for a sign-in pause", () => {
    expect(liveStepCopy({ ...base, state: "waiting_on_you", handOverReason: "sign_in" })).toContain("sign in");
  });

  it("keeps the approval wording when a step waits on an approval", () => {
    expect(liveStepCopy({ ...base, state: "waiting_on_you", pendingApprovalId: "approval-1" })).toBe(
      "Waiting for your decision before the next step.",
    );
  });

  it("shows the live step while running", () => {
    expect(liveStepCopy(base)).toBe("Opening the shop");
  });
});
