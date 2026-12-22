import { describe, expect, it } from "vitest";
import { ErrandPointerStillDownError, type ErrandOperatorPointerEvent } from "@goatcitadel/policy-engine";
import {
  ERRAND_REMOTE_END_WAIT_MS,
  ERRAND_REMOTE_HOLD_CONTACT_MS,
  ERRAND_REMOTE_HOLD_MAX_MS,
  ErrandRemotePointer,
  type ErrandRemoteHoldEnd,
  type ErrandRemotePointerTimers,
} from "./errand-remote-pointer.js";

/** A manual clock: `advance` fires due timers in order. */
function fakeTimers(): ErrandRemotePointerTimers & { advance(ms: number): void } {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => now,
    setTimeout(callback, ms) {
      const id = nextId++;
      pending.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(handle) {
      pending.delete(handle as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
  };
}

function setup() {
  const sent: ErrandOperatorPointerEvent[] = [];
  const ended: Array<{ heldMs: number; why: ErrandRemoteHoldEnd }> = [];
  const timers = fakeTimers();
  const pointer = new ErrandRemotePointer({
    relay: async (event) => {
      sent.push(event);
    },
    onPressEnded: (heldMs, why) => ended.push({ heldMs, why }),
    timers,
  });
  return { sent, ended, timers, pointer };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("ErrandRemotePointer", () => {
  it("holds a press for exactly as long as the operator does", async () => {
    const { sent, ended, timers, pointer } = setup();
    expect(await pointer.apply({ type: "down", x: 100, y: 200 })).toEqual({ status: "accepted" });
    expect(pointer.isPressed()).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      timers.advance(900);
      await pointer.apply({ type: "move", x: 100, y: 200 });
    }
    timers.advance(200);
    expect(await pointer.apply({ type: "up", x: 100, y: 200 })).toEqual({ status: "accepted", heldMs: 3_800 });
    expect(sent.map((event) => event.type)).toEqual(["down", "move", "move", "move", "move", "up"]);
    expect(ended).toEqual([{ heldMs: 3_800, why: "released" }]);
    expect(pointer.isPressed()).toBe(false);
  });

  it("drags when the operator moves while pressed", async () => {
    const { sent, pointer } = setup();
    await pointer.apply({ type: "down", x: 10, y: 10 });
    await pointer.apply({ type: "move", x: 60, y: 10 });
    await pointer.apply({ type: "up", x: 120, y: 10 });
    expect(sent).toEqual([
      { type: "down", x: 10, y: 10 },
      { type: "move", x: 60, y: 10 },
      { type: "up", x: 120, y: 10 },
    ]);
  });

  it("taps with a press and an immediate release", async () => {
    const { sent, ended, pointer } = setup();
    expect(await pointer.apply({ type: "tap", x: 5, y: 6 })).toEqual({ status: "accepted" });
    expect(sent).toEqual([
      { type: "down", x: 5, y: 6 },
      { type: "up", x: 5, y: 6 },
    ]);
    expect(ended).toEqual([]);
  });

  it("refuses a second press, and a move or release with nothing pressed", async () => {
    const { pointer } = setup();
    expect(await pointer.apply({ type: "move", x: 1, y: 1 })).toEqual({ status: "refused", reason: "not_pressed" });
    expect(await pointer.apply({ type: "up", x: 1, y: 1 })).toEqual({ status: "refused", reason: "not_pressed" });
    await pointer.apply({ type: "down", x: 1, y: 1 });
    expect(await pointer.apply({ type: "down", x: 2, y: 2 })).toEqual({ status: "refused", reason: "already_pressed" });
    expect(await pointer.apply({ type: "tap", x: 2, y: 2 })).toEqual({ status: "refused", reason: "already_pressed" });
  });

  it("releases a press when the operator's device goes quiet", async () => {
    const { sent, ended, timers, pointer } = setup();
    await pointer.apply({ type: "down", x: 7, y: 8 });
    timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
    await settle();
    expect(sent.at(-1)).toEqual({ type: "up", x: 7, y: 8 });
    expect(ended).toEqual([{ heldMs: ERRAND_REMOTE_HOLD_CONTACT_MS, why: "lost_contact" }]);
    expect(pointer.isPressed()).toBe(false);
  });

  it("releases a press at the time cap even while moves keep arriving", async () => {
    const { ended, timers, pointer } = setup();
    await pointer.apply({ type: "down", x: 0, y: 0 });
    for (let elapsed = 0; elapsed < ERRAND_REMOTE_HOLD_MAX_MS; elapsed += 1_000) {
      timers.advance(1_000);
      await settle();
      if (pointer.isPressed()) await pointer.apply({ type: "move", x: 0, y: 0 });
    }
    await settle();
    expect(ended).toEqual([{ heldMs: ERRAND_REMOTE_HOLD_MAX_MS, why: "timed_out" }]);
    expect(pointer.isPressed()).toBe(false);
  });

  it("releases a held press when the pause ends, then refuses everything", async () => {
    const { sent, ended, timers, pointer } = setup();
    await pointer.apply({ type: "down", x: 3, y: 4 });
    timers.advance(1_500);
    await pointer.end();
    expect(sent.at(-1)).toEqual({ type: "up", x: 3, y: 4 });
    expect(ended).toEqual([{ heldMs: 1_500, why: "ended" }]);
    expect(await pointer.apply({ type: "tap", x: 1, y: 1 })).toEqual({ status: "refused", reason: "ended" });
  });

  it("never forgets a press whose release cannot reach the page", async () => {
    const ended: ErrandRemoteHoldEnd[] = [];
    const timers = fakeTimers();
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        if (event.type === "up") throw new Error("page gone");
      },
      onPressEnded: (_heldMs, why) => ended.push(why),
      timers,
    });
    await pointer.apply({ type: "down", x: 0, y: 0 });
    timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
    await settle();
    // The button may still be down, so the press is kept for a later release to retry; it has not ended.
    expect(ended).toEqual([]);
    expect(pointer.isPressed()).toBe(true);
    // Still held after the end: the caller retires the window.
    await expect(pointer.end()).resolves.toBe(false);
  });

  it("keeps a tap whose release failed tracked, so the pause's end still lets go", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    let failUp = true;
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event);
        if (event.type === "up" && failUp) throw new Error("release failed");
      },
      timers: fakeTimers(),
    });
    await expect(pointer.apply({ type: "tap", x: 5, y: 6 })).rejects.toThrow("release failed");
    expect(pointer.isPressed()).toBe(true);
    failUp = false;
    await pointer.end();
    expect(pointer.isPressed()).toBe(false);
    expect(sent.map((event) => event.type)).toEqual(["down", "up", "up"]);
  });

  it("hands the page a live pause check for presses and moves that fails closed once ended", async () => {
    const checks: Array<{ type: string; check?: () => boolean }> = [];
    let paused = true;
    const pointer = new ErrandRemotePointer({
      relay: async (event, stillAllowed) => {
        checks.push({ type: event.type, check: stillAllowed });
      },
      stillAllowed: () => paused,
      timers: fakeTimers(),
    });
    await pointer.apply({ type: "down", x: 1, y: 1 });
    await pointer.apply({ type: "move", x: 2, y: 2 });
    const [down, move] = checks;
    expect(down?.check?.()).toBe(true);
    paused = false;
    expect(move?.check?.()).toBe(false);
    paused = true;
    await pointer.end();
    expect(down?.check?.()).toBe(false);
    // The release itself carries no check: it always lets go.
    expect(checks.at(-1)).toEqual({ type: "up", check: undefined });
  });

  it("keeps a press whose safety release failed, so the pause's end tries again", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    const ended: ErrandRemoteHoldEnd[] = [];
    let failures = 2;
    const timers = fakeTimers();
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event);
        if (event.type === "up" && failures > 0) {
          failures -= 1;
          throw new Error("release failed");
        }
      },
      onPressEnded: (_heldMs, why) => ended.push(why),
      timers,
    });
    await pointer.apply({ type: "down", x: 1, y: 1 });
    timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
    await settle();
    // The safety release failed: the press is still tracked, and the failed release did not read as a let-go.
    expect(pointer.isPressed()).toBe(true);
    expect(ended).toEqual([]);
    // The operator lifting the finger tries again; it fails too and the press is kept.
    await expect(pointer.apply({ type: "up", x: 1, y: 1 })).rejects.toThrow("release failed");
    expect(pointer.isPressed()).toBe(true);
    await pointer.end();
    expect(pointer.isPressed()).toBe(false);
    expect(ended).toEqual(["ended"]);
    expect(sent.map((event) => event.type)).toEqual(["down", "up", "up", "up"]);
  });

  it("takes only a release once a release has failed: a move retries it and is refused", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    let failures = 1;
    const timers = fakeTimers();
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event);
        if (event.type === "up" && failures > 0) {
          failures -= 1;
          throw new Error("release failed");
        }
      },
      timers,
    });
    await pointer.apply({ type: "down", x: 1, y: 1 });
    timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
    await settle();
    expect(pointer.isPressed()).toBe(true);
    expect(await pointer.apply({ type: "move", x: 9, y: 9 })).toEqual({ status: "refused", reason: "not_pressed" });
    // The move was never sent; it retried the release, which went through.
    expect(sent.map((event) => event.type)).toEqual(["down", "up", "up"]);
    expect(pointer.isPressed()).toBe(false);
  });

  it("records a press or tap before it reaches the page, and sends nothing if the record fails", async () => {
    const { sent, pointer } = setup();
    const order: string[] = [];
    await pointer.apply({ type: "tap", x: 1, y: 1 }, async (kind) => {
      order.push(`record ${kind} after ${sent.length} sent`);
    });
    expect(order).toEqual(["record tap after 0 sent"]);
    await expect(
      pointer.apply({ type: "down", x: 2, y: 2 }, async () => {
        throw new Error("not recorded");
      }),
    ).rejects.toThrow("not recorded");
    expect(pointer.isPressed()).toBe(false);
    expect(sent.map((event) => event.type)).toEqual(["down", "up"]);
  });

  it("puts a tap whose release failed into release-only: a move retries the release and is not sent", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    let failures = 1;
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event);
        if (event.type === "up" && failures > 0) {
          failures -= 1;
          throw new Error("release failed");
        }
      },
      timers: fakeTimers(),
    });
    await expect(pointer.apply({ type: "tap", x: 3, y: 4 })).rejects.toThrow("release failed");
    expect(await pointer.apply({ type: "move", x: 9, y: 9 })).toEqual({ status: "refused", reason: "not_pressed" });
    expect(sent.map((event) => event.type)).toEqual(["down", "up", "up"]);
    expect(pointer.isPressed()).toBe(false);
  });

  it("reports a failed release retry, and keeps the press release-only", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    const timers = fakeTimers();
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event);
        if (event.type === "up") throw new Error("release failed");
      },
      timers,
    });
    await pointer.apply({ type: "down", x: 1, y: 1 });
    timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
    await settle();
    await expect(pointer.apply({ type: "move", x: 9, y: 9 })).rejects.toThrow("release failed");
    expect(pointer.isPressed()).toBe(true);
    expect(sent.map((event) => event.type)).toEqual(["down", "up", "up"]);
  });

  it("lets only the gesture that pressed drag or let go", async () => {
    const { sent, pointer } = setup();
    await pointer.apply({ type: "down", x: 1, y: 1, owner: "phone:a" });
    expect(await pointer.apply({ type: "move", x: 9, y: 9, owner: "tablet:b" })).toEqual({
      status: "refused",
      reason: "not_yours",
    });
    expect(await pointer.apply({ type: "up", x: 9, y: 9, owner: "phone:c" })).toEqual({
      status: "refused",
      reason: "not_yours",
    });
    expect(pointer.isPressed()).toBe(true);
    expect(await pointer.apply({ type: "up", x: 1, y: 1, owner: "phone:a" })).toMatchObject({ status: "accepted" });
    expect(sent.map((event) => event.type)).toEqual(["down", "up"]);
  });

  it("presses only on the page its image showed, and lets go when that page changes", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    const ended: ErrandRemoteHoldEnd[] = [];
    let revision = 2;
    const pointer = new ErrandRemotePointer({
      relay: async (event, stillAllowed) => {
        if (event.type !== "up" && stillAllowed?.() === false) throw new Error("no longer allowed");
        sent.push(event);
      },
      pageRevision: () => revision,
      onPressEnded: (_heldMs, why) => ended.push(why),
      timers: fakeTimers(),
    });
    for (const page of [undefined, 1]) {
      expect(await pointer.apply({ type: "down", x: 1, y: 1, page })).toEqual({
        status: "refused",
        reason: "page_changed",
      });
      expect(await pointer.apply({ type: "tap", x: 1, y: 1, page })).toEqual({
        status: "refused",
        reason: "page_changed",
      });
    }
    expect(sent).toEqual([]);
    expect(await pointer.apply({ type: "down", x: 1, y: 1, page: 2 })).toEqual({ status: "accepted" });
    revision = 3;
    expect(await pointer.apply({ type: "move", x: 5, y: 5 })).toEqual({ status: "refused", reason: "page_changed" });
    expect(sent.map((event) => event.type)).toEqual(["down", "up"]);
    expect(ended).toEqual(["page_changed"]);
    expect(pointer.isPressed()).toBe(false);
  });

  it("answers a press refused where it reached the page as a refusal, not a failure", async () => {
    let revision = 2;
    let allowed = true;
    const pointer = new ErrandRemotePointer({
      relay: async (event, stillAllowed) => {
        // The page changes, or the pause ends, while the press waits to reach it.
        if (event.type === "down") {
          revision = allowed ? 3 : revision;
          if (stillAllowed?.() === false) throw new Error("no longer allowed");
        }
      },
      stillAllowed: () => allowed,
      pageRevision: () => revision,
      timers: fakeTimers(),
    });
    expect(await pointer.apply({ type: "down", x: 1, y: 1, page: 2 })).toEqual({
      status: "refused",
      reason: "page_changed",
    });
    expect(await pointer.apply({ type: "tap", x: 1, y: 1, page: 3 })).toEqual({ status: "accepted" });
    revision = 4;
    expect(pointer.isPressed()).toBe(false);
    allowed = false;
    const ending = new ErrandRemotePointer({
      relay: async (event, stillAllowed) => {
        if (event.type === "down" && stillAllowed?.() === false) throw new Error("no longer allowed");
      },
      stillAllowed: () => allowed,
      timers: fakeTimers(),
    });
    expect(await ending.apply({ type: "down", x: 1, y: 1 })).toEqual({ status: "refused", reason: "ended" });
    const broken = new ErrandRemotePointer({
      relay: async () => {
        throw new Error("browser gone");
      },
      timers: fakeTimers(),
    });
    await expect(broken.apply({ type: "down", x: 1, y: 1 })).rejects.toThrow("browser gone");
  });

  it.each(["down", "tap"] as const)(
    "keeps a failed %s whose button may still be down, and retries the release on its own",
    async (type) => {
      const sent: string[] = [];
      const timers = fakeTimers();
      const pointer = new ErrandRemotePointer({
        relay: async (event) => {
          sent.push(event.type);
          if (event.type === "down") throw new ErrandPointerStillDownError();
        },
        timers,
      });
      await expect(pointer.apply({ type, x: 1, y: 1 })).rejects.toBeInstanceOf(ErrandPointerStillDownError);
      expect(pointer.isPressed()).toBe(true);
      expect(await pointer.apply({ type: "down", x: 2, y: 2 })).toEqual({
        status: "refused",
        reason: "already_pressed",
      });
      timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
      await settle();
      expect(sent).toEqual(["down", "up"]);
      expect(pointer.isPressed()).toBe(false);
    },
  );

  it("never drags with a failed press: a move only lets go of it", async () => {
    const sent: string[] = [];
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event.type);
        if (event.type === "down") throw new ErrandPointerStillDownError();
      },
      timers: fakeTimers(),
    });
    await expect(pointer.apply({ type: "down", x: 1, y: 1 })).rejects.toThrow();
    expect(await pointer.apply({ type: "move", x: 9, y: 9 })).toEqual({ status: "refused", reason: "not_pressed" });
    expect(sent).toEqual(["down", "up"]);
  });

  it("lets go of a failed press where it was made, even when the operator lets go elsewhere", async () => {
    const sent: ErrandOperatorPointerEvent[] = [];
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        sent.push(event);
        if (event.type === "down") throw new ErrandPointerStillDownError();
      },
      timers: fakeTimers(),
    });
    await expect(pointer.apply({ type: "down", x: 1, y: 1 })).rejects.toThrow();
    expect(await pointer.apply({ type: "up", x: 9, y: 9 })).toMatchObject({ status: "accepted" });
    expect(sent.at(-1)).toEqual({ type: "up", x: 1, y: 1 });
  });

  it("reports a failed press as not let go when the pause ends and it still cannot be released", async () => {
    let paused = true;
    const pointer = new ErrandRemotePointer({
      relay: async (event) => {
        // The pause ends while the press is failing: the refusal must not hide the held button.
        paused = false;
        throw event.type === "down" ? new ErrandPointerStillDownError() : new Error("up failed");
      },
      stillAllowed: () => paused,
      timers: fakeTimers(),
    });
    expect(await pointer.apply({ type: "down", x: 1, y: 1 })).toEqual({ status: "refused", reason: "ended" });
    // False tells the caller to close the errand's window.
    await expect(pointer.end()).resolves.toBe(false);
  });

  it("does not wait on stalled input to end: it gives up after the bound and reports the press as not let go", async () => {
    const timers = fakeTimers();
    const pointer = new ErrandRemotePointer({
      relay: (event) => (event.type === "move" ? new Promise<void>(() => undefined) : Promise.resolve()),
      timers,
    });
    await pointer.apply({ type: "down", x: 1, y: 1 });
    void pointer.apply({ type: "move", x: 2, y: 2 });
    // The move is now on its way to the page, and never arrives.
    await settle();
    let done: boolean | undefined;
    const ending = pointer.end().then((letGo) => (done = letGo));
    await settle();
    expect(done).toBeUndefined();
    timers.advance(ERRAND_REMOTE_END_WAIT_MS);
    await ending;
    expect(done).toBe(false);
  });

  it("never lets a safety timer armed for one press let go of a later one", async () => {
    const timers = fakeTimers();
    const sent: ErrandOperatorPointerEvent[] = [];
    const ended: ErrandRemoteHoldEnd[] = [];
    let unstall!: () => void;
    const pointer = new ErrandRemotePointer({
      relay: (event) => {
        sent.push(event);
        return event.type === "move" ? new Promise<void>((resolve) => (unstall = resolve)) : Promise.resolve();
      },
      onPressEnded: (_heldMs, why) => ended.push(why),
      timers,
    });
    await pointer.apply({ type: "down", x: 1, y: 1, owner: "a" });
    const move = pointer.apply({ type: "move", x: 2, y: 2, owner: "a" });
    await settle();
    // The first press's release and a second press queue behind the stalled move; then its contact timer fires.
    const up = pointer.apply({ type: "up", x: 2, y: 2, owner: "a" });
    const down = pointer.apply({ type: "down", x: 3, y: 3, owner: "b" });
    timers.advance(ERRAND_REMOTE_HOLD_CONTACT_MS);
    unstall();
    await move;
    await up;
    await down;
    await settle();
    expect(pointer.isPressed()).toBe(true);
    expect(ended).toEqual(["released"]);
    expect(await pointer.apply({ type: "up", x: 3, y: 3, owner: "b" })).toMatchObject({ status: "accepted" });
  });

  it("ends cleanly when nothing is held", async () => {
    const { pointer } = setup();
    await expect(pointer.end()).resolves.toBe(true);
  });
});
