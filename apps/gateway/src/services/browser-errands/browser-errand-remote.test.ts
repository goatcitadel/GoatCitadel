import { describe, expect, it, vi } from "vitest";
import type { ErrandBrowserSession } from "@goatcitadel/policy-engine";
import { createRemoteHandOver, type RemotePausableErrand } from "./browser-errand-remote.js";
import { ErrandRemotePointer } from "./errand-remote-pointer.js";

/** An errand paused on a bot check, with its own relay for that pause. */
function pausedErrand(): RemotePausableErrand {
  return {
    view: { errandId: "errand-1", state: "waiting_on_you", stepText: "", handOverReason: "bot_check" },
    stopping: false,
    controller: new AbortController(),
    handBackWaiters: { size: 1 },
    remotePointer: new ErrandRemotePointer({ relay: async () => undefined }),
  };
}

function fakeBrowser(capture: () => Promise<Buffer>): ErrandBrowserSession {
  return {
    isClosed: () => false,
    captureForPeople: capture,
    navigationRevision: () => 0,
  } as unknown as ErrandBrowserSession;
}

describe("createRemoteHandOver", () => {
  it("hands back only the pause the operator was looking at, not one that began meanwhile", async () => {
    const errand = pausedErrand();
    const handBack = vi.fn();
    const remote = createRemoteHandOver(
      () => ({ errand, browser: fakeBrowser(async () => Buffer.from("png")) }),
      handBack,
      async () => {
        // A new bot-check pause begins while the hand back is being recorded.
        errand.remotePointer = new ErrandRemotePointer({ relay: async () => undefined });
      },
    );
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    // Named right when sent: the audit write is what lets the new pause begin.
    expect(await remote.handBack("errand-1", "phone", errand.remotePointer!.pauseId)).toBe(false);
    expect(handBack).not.toHaveBeenCalled();
  });

  it("does not serve a capture that finished after its pause ended", async () => {
    const errand = pausedErrand();
    const remote = createRemoteHandOver(
      () => ({
        errand,
        browser: fakeBrowser(async () => {
          errand.view.state = "running";
          return Buffer.from("resumed-page");
        }),
      }),
      vi.fn(),
    );
    expect(await remote.readScreen("errand-1")).toEqual({ ok: false, reason: "not_paused" });
  });

  it("refuses a Hand back that names another pause, before recording anything", async () => {
    const errand = pausedErrand();
    const handBack = vi.fn();
    const audit = vi.fn(async () => undefined);
    const remote = createRemoteHandOver(
      () => ({ errand, browser: fakeBrowser(async () => Buffer.from("png")) }),
      handBack,
      audit,
    );
    expect(await remote.handBack("errand-1", "phone", "pause-from-another-screen")).toBe(false);
    expect(audit).not.toHaveBeenCalled();
    expect(handBack).not.toHaveBeenCalled();
  });

  it("refuses every remote access to a pause that has no relay", async () => {
    const errand = { ...pausedErrand(), remotePointer: undefined };
    const capture = vi.fn(async () => Buffer.from("png"));
    const handBack = vi.fn();
    const remote = createRemoteHandOver(() => ({ errand, browser: fakeBrowser(capture) }), handBack);
    expect(await remote.readScreen("errand-1")).toEqual({ ok: false, reason: "not_paused" });
    expect(await remote.handBack("errand-1", "phone", "pause-from-another-screen")).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(handBack).not.toHaveBeenCalled();
  });
});
