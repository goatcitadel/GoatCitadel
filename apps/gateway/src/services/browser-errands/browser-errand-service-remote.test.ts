import { describe, expect, it, vi } from "vitest";
import { buildService, errandRequest, outcome } from "./browser-errand-test-fixtures.js";
import type { ErrandLoopDeps } from "./errand-loop.js";

/** A loop that pauses once for the operator with `reason`, then finishes with how the pause ended. */
function pausingLoop(reason: "sign_in" | "bot_check" | "operator", seen: string[]) {
  return async (deps: ErrandLoopDeps) => {
    const answer = await deps.waitForHandBack(reason);
    seen.push(answer);
    return outcome(answer === "stopped" ? "stopped" : "done");
  };
}

async function pausedErrandId(service: ReturnType<typeof buildService>["service"]): Promise<string> {
  await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("waiting_on_you"));
  return service.getStatus("tool-run-1")!.errandId;
}

/** The pause the phone's screen image names, as its presses and Hand back send it back. */
async function pauseOf(service: ReturnType<typeof buildService>["service"], errandId: string): Promise<string> {
  const screen = await service.remote.readScreen(errandId);
  if (!screen.ok) throw new Error("not paused");
  return screen.pause;
}

describe("BrowserErrandService remote hand-over", () => {
  it("shows the page, relays the operator's press and hands back from another device", async () => {
    const seen: string[] = [];
    const { service, browser } = buildService(vi.fn, { runLoop: pausingLoop("bot_check", seen) });
    const running = service.run(errandRequest());
    const errandId = await pausedErrandId(service);
    const pause = await pauseOf(service, errandId);
    expect(service.getStatus("tool-run-1")?.handOverReason).toBe("bot_check");

    expect(await service.remote.readScreen(errandId)).toEqual({
      ok: true,
      png: Buffer.from("people-png"),
      pause,
      page: 0,
    });
    expect(
      await service.remote.relayPointer(errandId, { type: "down", x: 640, y: 400, page: 0, pause }, "phone"),
    ).toEqual({
      status: "accepted",
    });
    await service.remote.relayPointer(errandId, { type: "move", x: 640, y: 400 }, "phone");
    const released = await service.remote.relayPointer(errandId, { type: "up", x: 640, y: 400 }, "phone");
    expect(released).toMatchObject({ status: "accepted" });
    expect(browser.pointerEvents.map((event) => event.type)).toEqual(["down", "move", "up"]);
    expect(service.getStatus("tool-run-1")?.stepText).toMatch(
      /^You pressed and held for \d+\.\d s from another device$/,
    );

    expect(await service.remote.handBack(errandId, "phone", pause)).toBe(true);
    await expect(running).resolves.toMatchObject({ outcome: "done" });
    expect(seen).toEqual(["resumed"]);
    await service.dispose();
  });

  it("refuses a press, a tap and Hand back aimed at another pause's screen", async () => {
    const { service, browser } = buildService(vi.fn, { runLoop: pausingLoop("bot_check", []) });
    const running = service.run(errandRequest());
    const errandId = await pausedErrandId(service);
    const pause = await pauseOf(service, errandId);
    const stale = "pause-from-another-screen";
    for (const type of ["down", "tap"] as const) {
      expect(await service.remote.relayPointer(errandId, { type, x: 1, y: 1, page: 0, pause: stale }, "phone")).toEqual(
        { status: "refused", reason: "page_changed" },
      );
    }
    expect(await service.remote.relayPointer(errandId, { type: "down", x: 1, y: 1, page: 0 }, "phone")).toEqual({
      status: "refused",
      reason: "page_changed",
    });
    expect(await service.remote.handBack(errandId, "phone", stale)).toBe(false);
    expect(browser.pointerEvents).toEqual([]);
    expect(await service.remote.handBack(errandId, "phone", pause)).toBe(true);
    await running;
    await service.dispose();
  });

  it("records each accepted tap, press and hand back with who sent it, and no coordinates", async () => {
    const audited: unknown[] = [];
    const { service } = buildService(vi.fn, { runLoop: pausingLoop("bot_check", []) }, async (entry) => {
      audited.push(entry);
    });
    const running = service.run(errandRequest());
    const errandId = await pausedErrandId(service);
    const pause = await pauseOf(service, errandId);
    await service.remote.relayPointer(errandId, { type: "tap", x: 1, y: 2, page: 0, pause }, "phone");
    await service.remote.relayPointer(errandId, { type: "down", x: 3, y: 4, page: 0, pause }, "phone");
    // Refused (already pressed): not recorded.
    await service.remote.relayPointer(errandId, { type: "down", x: 3, y: 4, page: 0, pause }, "phone");
    await service.remote.relayPointer(errandId, { type: "up", x: 3, y: 4 }, "phone");
    await service.remote.handBack(errandId, "phone", pause);
    await running;
    expect(audited).toEqual([
      { errandId, actorId: "phone", kind: "tap" },
      { errandId, actorId: "phone", kind: "press" },
      { errandId, actorId: "phone", kind: "hand_back" },
    ]);
    await service.dispose();
  });

  it("closes the window when a held press cannot be let go as the pause ends", async () => {
    const { service, browser } = buildService(vi.fn, { runLoop: pausingLoop("bot_check", []) });
    browser.relayOperatorPointer = async (event) => {
      browser.pointerEvents.push(event);
      if (event.type === "up") throw new Error("page gone");
    };
    const running = service.run(errandRequest());
    const errandId = await pausedErrandId(service);
    const pause = await pauseOf(service, errandId);
    await service.remote.relayPointer(errandId, { type: "down", x: 10, y: 20, page: 0, pause }, "phone");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    browser.fireOverlay({ type: "hand_back" });
    await running.catch(() => undefined);
    expect(browser.close).toHaveBeenCalled();
    warn.mockRestore();
    await service.dispose();
  });

  it("lets go of a press still held when the errand is handed back from the window", async () => {
    const { service, browser } = buildService(vi.fn, { runLoop: pausingLoop("bot_check", []) });
    const running = service.run(errandRequest());
    const errandId = await pausedErrandId(service);
    const pause = await pauseOf(service, errandId);
    await service.remote.relayPointer(errandId, { type: "down", x: 10, y: 20, page: 0, pause }, "phone");
    browser.fireOverlay({ type: "hand_back" });
    await expect(running).resolves.toMatchObject({ outcome: "done" });
    expect(browser.pointerEvents).toEqual([
      { type: "down", x: 10, y: 20 },
      { type: "up", x: 10, y: 20 },
    ]);
    // The errand has finished, so the phone gets nothing more onto the page.
    expect(
      await service.remote.relayPointer(errandId, { type: "tap", x: 1, y: 1, page: 0, pause }, "phone"),
    ).toMatchObject({
      status: "unavailable",
    });
    expect(browser.pointerEvents).toHaveLength(2);
    await service.dispose();
  });

  it("lets go of a held press when the errand is stopped", async () => {
    const { service, browser } = buildService(vi.fn, { runLoop: pausingLoop("bot_check", []) });
    const running = service.run(errandRequest());
    const errandId = await pausedErrandId(service);
    const pause = await pauseOf(service, errandId);
    await service.remote.relayPointer(errandId, { type: "down", x: 5, y: 5, page: 0, pause }, "phone");
    await service.stop(errandId, "operator");
    await expect(running).resolves.toMatchObject({ outcome: "stopped" });
    expect(browser.pointerEvents.at(-1)).toEqual({ type: "up", x: 5, y: 5 });
    await service.dispose();
  });

  it.each(["sign_in", "operator"] as const)("refuses every remote request during a %s pause", async (reason) => {
    const { service, browser } = buildService(vi.fn, { runLoop: pausingLoop(reason, []) });
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(["waiting_on_you", "taken_over"]).toContain(service.getStatus("tool-run-1")?.state));
    const errandId = service.getStatus("tool-run-1")!.errandId;
    const pause = "pause-from-another-screen";
    expect(await service.remote.readScreen(errandId)).toEqual({ ok: false, reason: "not_paused" });
    expect(await service.remote.relayPointer(errandId, { type: "tap", x: 1, y: 1, page: 0, pause }, "phone")).toEqual({
      status: "unavailable",
      reason: "not_paused",
    });
    expect(await service.remote.handBack(errandId, "phone", pause)).toBe(false);
    expect(browser.pointerEvents).toEqual([]);
    await service.stop(errandId, "operator");
    await running;
    await service.dispose();
  });

  it("refuses an unknown errand and a running one", async () => {
    let release!: () => void;
    const { service } = buildService(vi.fn, {
      runLoop: async () => {
        await new Promise<void>((resolve) => (release = resolve));
        return outcome("done");
      },
    });
    const running = service.run(errandRequest());
    await vi.waitFor(() => expect(service.getStatus("tool-run-1")?.state).toBe("running"));
    const errandId = service.getStatus("tool-run-1")!.errandId;
    const pause = "pause-from-another-screen";
    expect(await service.remote.readScreen("nope")).toEqual({ ok: false, reason: "not_found" });
    expect(await service.remote.readScreen(errandId)).toEqual({ ok: false, reason: "not_paused" });
    expect(await service.remote.handBack(errandId, "phone", pause)).toBe(false);
    release();
    await running;
    await service.dispose();
  });
});
