import { describe, expect, it } from "vitest";
import { ChatSteerService } from "./chat-steer-service";

describe("ChatSteerService", () => {
  it("returns rejected when no active turn is registered for the session", () => {
    const service = new ChatSteerService();
    const result = service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "go faster" });
    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/no active turn/i);
  });

  it("accepts when an active turn is registered and drains in order", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    expect(service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "first" }).accepted).toBe(true);
    expect(service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "second" }).accepted).toBe(true);
    const drained = service.drainPending({ sessionId: "s-1", turnId: "t-1" });
    expect(drained.map((item) => item.instruction)).toEqual(["first", "second"]);
    expect(service.drainPending({ sessionId: "s-1", turnId: "t-1" })).toEqual([]);
  });

  it("clears the active turn on unregister", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    service.unregisterActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    expect(service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "x" }).accepted).toBe(false);
  });

  it("rejects steer for stale turnId", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-2" }); // replaces t-1
    const drained = service.drainPending({ sessionId: "s-1", turnId: "t-1" });
    expect(drained).toEqual([]);
  });

  it("puts requeued steers back ahead of steers sent since the drain", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "first" });
    service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "second" });
    const drained = service.drainPending({ sessionId: "s-1", turnId: "t-1" });
    service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "third" });

    service.requeuePending({ sessionId: "s-1", turnId: "t-1", items: drained.slice(1) });

    expect(service.drainPending({ sessionId: "s-1", turnId: "t-1" }).map((item) => item.instruction)).toEqual([
      "second",
      "third",
    ]);
  });

  it("ignores a requeue for a turn that is no longer the active one", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "first" });
    const drained = service.drainPending({ sessionId: "s-1", turnId: "t-1" });
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-2" });

    service.requeuePending({ sessionId: "s-1", turnId: "t-1", items: drained });
    service.requeuePending({ sessionId: "s-2", turnId: "t-1", items: drained });

    expect(service.drainPending({ sessionId: "s-1", turnId: "t-2" })).toEqual([]);
    expect(service.drainPending({ sessionId: "s-2", turnId: "t-1" })).toEqual([]);
  });

  it("refuses new steers once the turn closes but still drains the ones queued before", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-1" });
    service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "before close" });

    service.closeActiveTurn({ sessionId: "s-1", turnId: "t-1", reason: "This reply is finishing." });

    expect(service.enqueue({ sessionId: "s-1", expectedTurnId: "t-1", instruction: "after close" })).toEqual({
      sessionId: "s-1",
      turnId: "t-1",
      accepted: false,
      reason: "This reply is finishing.",
    });
    expect(service.drainPending({ sessionId: "s-1", turnId: "t-1" }).map((item) => item.instruction)).toEqual([
      "before close",
    ]);
  });

  it("leaves a newer turn open when an older turn closes", () => {
    const service = new ChatSteerService();
    service.registerActiveTurn({ sessionId: "s-1", turnId: "t-2" });

    service.closeActiveTurn({ sessionId: "s-1", turnId: "t-1", reason: "This reply is finishing." });

    expect(service.enqueue({ sessionId: "s-1", expectedTurnId: "t-2", instruction: "x" }).accepted).toBe(true);
  });
});
