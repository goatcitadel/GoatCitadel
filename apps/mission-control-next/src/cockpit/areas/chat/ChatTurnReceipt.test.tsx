// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThreadTurnRecord } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { InspectorProvider, useInspector } from "../../app/inspector";
import { TurnReceipt } from "./ChatTurnReceipt";

// Catalog labels read the query cache; the model id stands in for its name here.
vi.mock("../../data/use-model-label", () => ({
  useModelLabel: (_providerId?: string, modelId?: string) => modelId ?? "Unknown model",
}));

let root: Root;
let container: HTMLDivElement;
let inspector: ReturnType<typeof useInspector>;

function Probe() {
  inspector = useInspector();
  return null;
}

const turn = {
  turnId: "turn-1",
  trace: {
    status: "completed",
    model: "model-a",
    completion: { latencyMs: 1200, usage: { costUsd: 0.01, costSource: "provider" } },
  },
  toolRuns: [],
  citations: [],
} as unknown as ChatThreadTurnRecord;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("TurnReceipt", () => {
  it("opens the Message tab of the Chat inspector from a receipt", async () => {
    const onInspectTurn = vi.fn();
    await act(async () =>
      root.render(
        <InspectorProvider>
          <TurnReceipt turn={turn} onInspectTurn={onInspectTurn} />
          <Probe />
        </InspectorProvider>,
      ),
    );
    const receipt = container.querySelector("button")!;
    // The accessible name starts with the visible receipt.
    expect(receipt.textContent).toMatch(/^What ran Done · model-a · .+$/);
    await act(async () => receipt.click());
    // The Chat area owns the inspector (source "chat") and opens its Message tab for this turn; the receipt no longer
    // opens a second, receipt-only details view.
    expect(onInspectTurn).toHaveBeenCalledExactlyOnceWith("turn-1");
    expect(inspector.content).toBeNull();
  });

  it("says what Review answer found, and nothing when no review ran", async () => {
    const reviewed = (answerReview: unknown) =>
      ({ ...turn, trace: { ...turn.trace, reflection: { answerReview } } }) as unknown as ChatThreadTurnRecord;
    await act(async () =>
      root.render(<TurnReceipt turn={reviewed({ outcome: "passed", issues: [], action: "recorded" })} />),
    );
    expect(container.textContent).toContain("Reviewed: no issues");
    await act(async () =>
      root.render(
        <TurnReceipt turn={reviewed({ outcome: "issues_found", issues: ["a", "b"], action: "noted_in_answer" })} />,
      ),
    );
    expect(container.textContent).toContain("Reviewed: 2 issues, noted in the answer");
    await act(async () => root.render(<TurnReceipt turn={turn} />));
    expect(container.textContent).not.toContain("Review");
  });

  it.each([
    ["not_done", "Replied"],
    ["unconfirmed", "Replied"],
    ["waiting", "Replied"],
    ["shown", "Done"],
    ["in_reply", "Done"],
  ])("says Done only when everything asked for is there: %s", async (state, label) => {
    const things = [{ text: "Run the tests", state, toolRunIds: [] }];
    const finishedWork = { phase: "finished", comparison: "made", things };
    const compared = (status: string) =>
      ({ ...turn, trace: { ...turn.trace, status, routing: { finishedWork } } }) as unknown as ChatThreadTurnRecord;
    const show = async (status: string) =>
      await act(async () => root.render(<TurnReceipt turn={compared(status)} onInspectTurn={vi.fn()} />));
    await show("completed");
    expect(container.querySelector("button")?.textContent).toMatch(new RegExp(`^What ran ${label} · model-a`, "u"));
    expect(container.querySelector("button .text-status-done") !== null).toBe(label === "Done");
    // A reply that was cut short says that, as it always did.
    await show("partial");
    expect(container.querySelector("button")?.textContent).toMatch(/^What ran Partial/u);
  });

  it.each([
    ["cancelled", "ContinueCancelled · model-a"],
    ["completed", "Done · model-a"],
  ])("offers Continue before the receipt only for a reply you stopped: %s", async (status, text) => {
    const ended = { ...turn, assistantMessage: { content: "Half of it." }, trace: { ...turn.trace, status } };
    const actions = {
      draft: "",
      canSend: true,
      selectedSessionId: "session-1",
    } as MissionThreadedActiveSessionSurfaceProps;
    const show = async (continueActions?: MissionThreadedActiveSessionSurfaceProps) =>
      await act(async () =>
        root.render(<TurnReceipt turn={ended as ChatThreadTurnRecord} continueActions={continueActions} />),
      );
    await show(actions);
    await vi.waitFor(() => expect(container.textContent).toMatch(new RegExp(`^${text}`, "u")));
    // Where no message can be sent from here, the receipt gets no actions.
    await show();
    expect(container.textContent).not.toContain("Continue");
  });

  it("is plain text when nothing can open the inspector", async () => {
    await act(async () => root.render(<TurnReceipt turn={turn} />));
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("model-a");
  });

  // #499: a turn that waited 12 s on an approval recorded 4 s of model time; the receipt read "1 tool · 4 s".
  it("reports the whole turn's recorded time, not only the time spent in model calls", async () => {
    const approvedTurn = {
      ...turn,
      trace: {
        ...turn.trace,
        startedAt: "2026-10-25T00:30:20.697Z",
        finishedAt: "2026-10-25T00:30:41.811Z",
        completion: { latencyMs: 4154 },
      },
      toolRuns: [{ toolRunId: "tool-1" }],
    } as unknown as ChatThreadTurnRecord;
    await act(async () => root.render(<TurnReceipt turn={approvedTurn} />));
    expect(container.textContent).toBe("Done · model-a · 1 tool call · 21 s total");
  });

  it("shows only reported facts when a turn was interrupted", async () => {
    const stopped = { ...turn, trace: { status: "cancelled" } } as ChatThreadTurnRecord;
    await act(async () => root.render(<TurnReceipt turn={stopped} onInspectTurn={vi.fn()} />));
    expect(container.textContent).toBe("What ran Cancelled");
    expect(container.querySelector(".text-status-done")).toBeNull();
  });

  it("names model time as model time when the turn's finish was not recorded", async () => {
    await act(async () => root.render(<TurnReceipt turn={turn} />));
    expect(container.textContent).toContain("1 s model time");
    expect(container.textContent).not.toContain("total");
  });
});
