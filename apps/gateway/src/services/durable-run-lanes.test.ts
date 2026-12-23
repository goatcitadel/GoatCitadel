import { describe, expect, it } from "vitest";
import { canStartDurableRun, describeDurableRunLane, type DurableRunLaneFacts } from "./durable-run-lanes.js";

const chat = (sessionId: string, unattended = false): DurableRunLaneFacts => ({ lane: "chat", sessionId, unattended });

describe("durable run lanes", () => {
  it("still runs scheduled work when only one chat may run at a time", () => {
    expect(canStartDurableRun(chat("job", true), [], 1)).toBe(true);
    expect(canStartDurableRun(chat("mine"), [chat("job", true)], 1)).toBe(false);
  });

  it("lets the operator use every place", () => {
    expect(canStartDurableRun(chat("d"), [chat("a"), chat("b"), chat("c")])).toBe(true);
    expect(canStartDurableRun(chat("e"), [chat("a"), chat("b"), chat("c"), chat("d")])).toBe(false);
  });

  it("does not tie runs together when neither names a chat", () => {
    const unnamed: DurableRunLaneFacts = { lane: "chat", unattended: false };
    expect(canStartDurableRun(unnamed, [unnamed])).toBe(true);
  });

  it("treats an unknown kind of work as background work", () => {
    expect(describeDurableRunLane({ workflowKey: "new.kind", payload: {}, metadata: {} })).toEqual({
      lane: "background",
      unattended: true,
    });
  });
});
