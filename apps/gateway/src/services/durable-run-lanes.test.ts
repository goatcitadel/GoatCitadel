import { describe, expect, it } from "vitest";
import {
  canStartDurableRun,
  createChatTurnActivityCheck,
  describeDurableRunLane,
  type DurableRunLaneFacts,
} from "./durable-run-lanes.js";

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

  it("leaves a chat turn running when its activity cannot be read, and ends it once it is seen to be quiet", async () => {
    let read = (): Promise<number> => Promise.resolve(4);
    const isActive = createChatTurnActivityCheck(
      { workflowKey: "chat.turn.execute", payload: { turnId: "turn-1" } },
      () => read(),
    )!;
    expect(await isActive()).toBe(true);
    read = () => Promise.reject(new Error("The database is busy."));
    expect(await isActive()).toBe(true);
    read = () => {
      throw new Error("The database is closed.");
    };
    expect(await isActive()).toBe(true);
    read = () => Promise.resolve(4);
    expect(await isActive()).toBe(false);
  });

  it("does not watch the activity of work that is not a chat turn", () => {
    const read = () => Promise.resolve(1);
    expect(createChatTurnActivityCheck({ workflowKey: "connector.delivery", payload: { turnId: "t" } }, read)).toBe(
      undefined,
    );
  });
});
