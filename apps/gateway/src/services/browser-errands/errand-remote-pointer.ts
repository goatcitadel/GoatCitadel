/**
 * The operator's own pointer, relayed from their phone or another screen to the errand's page while the errand is
 * paused on a bot check. A press lasts exactly as long as the operator holds it ("press and hold" checks need no special
 * case); a move while pressed drags. Nothing here presses on its own: every press comes from an operator `down`, and the
 * only automatic input is the safety release.
 */

import type { ErrandOperatorPointerEvent } from "@goatcitadel/policy-engine";

/** A press is released after this long even if the operator's device never sends its release. */
export const ERRAND_REMOTE_HOLD_MAX_MS = 20_000;
/** While pressed, the device sends a move at least this often; silence this long releases the press. */
export const ERRAND_REMOTE_HOLD_CONTACT_MS = 3_000;

export type ErrandRemotePointerInput = { type: "down" | "move" | "up" | "tap"; x: number; y: number };

export type ErrandRemotePointerResult =
  | { status: "accepted"; heldMs?: number }
  | { status: "refused"; reason: "already_pressed" | "not_pressed" | "ended" };

/** Why a press ended: the operator let go, it hit the time cap, their device went quiet, or the pause ended. */
export type ErrandRemoteHoldEnd = "released" | "timed_out" | "lost_contact" | "ended";

export interface ErrandRemotePointerTimers {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: ErrandRemotePointerTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Press {
  since: number;
  x: number;
  y: number;
  capTimer: unknown;
  contactTimer: unknown;
}

export interface ErrandRemotePointerOptions {
  relay(event: ErrandOperatorPointerEvent, stillAllowed?: () => boolean): Promise<void>;
  /** Checked again where a press or move reaches the page: false once the pause has ended. */
  stillAllowed?(): boolean;
  /** Told once per press when it ends, however it ended. */
  onPressEnded?(heldMs: number, why: ErrandRemoteHoldEnd): void;
  timers?: ErrandRemotePointerTimers;
}

export class ErrandRemotePointer {
  private press: Press | undefined;
  private ended = false;
  /** Pointer steps reach the page one at a time, in the order they arrived. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly timers: ErrandRemotePointerTimers;

  public constructor(private readonly options: ErrandRemotePointerOptions) {
    this.timers = options.timers ?? REAL_TIMERS;
  }

  public isPressed(): boolean {
    return this.press !== undefined;
  }

  public apply(input: ErrandRemotePointerInput): Promise<ErrandRemotePointerResult> {
    return this.enqueue(() => this.applyNow(input));
  }

  /** Ends the relay for good: a press still held is released (best effort), and later input is refused. */
  public end(): Promise<void> {
    this.ended = true;
    return this.enqueue(() => this.release("ended")).then(
      () => undefined,
      () => undefined,
    );
  }

  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const next = this.queue.then(step, step);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async applyNow(input: ErrandRemotePointerInput): Promise<ErrandRemotePointerResult> {
    if (this.ended) return { status: "refused", reason: "ended" };
    switch (input.type) {
      case "tap":
        if (this.press) return { status: "refused", reason: "already_pressed" };
        await this.pressAt(input);
        try {
          await this.options.relay({ type: "up", x: input.x, y: input.y });
        } catch (error) {
          // The button is still down: keep it tracked so the safety release or the pause's end lets go of it.
          this.press = this.newPress(input);
          throw error;
        }
        return { status: "accepted" };
      case "down":
        if (this.press) return { status: "refused", reason: "already_pressed" };
        await this.pressAt(input);
        this.press = this.newPress(input);
        return { status: "accepted" };
      case "move": {
        const press = this.press;
        if (!press) return { status: "refused", reason: "not_pressed" };
        this.timers.clearTimeout(press.contactTimer);
        this.press = { ...press, x: input.x, y: input.y, contactTimer: this.contactTimer() };
        await this.options.relay({ type: "move", x: input.x, y: input.y }, this.stillAllowed);
        return { status: "accepted" };
      }
      case "up": {
        if (!this.press) return { status: "refused", reason: "not_pressed" };
        this.press = { ...this.press, x: input.x, y: input.y };
        const heldMs = await this.release("released");
        return { status: "accepted", heldMs };
      }
    }
  }

  /** Fails closed once the pause has ended, including for input that waited in the queue meanwhile. */
  private readonly stillAllowed = (): boolean => !this.ended && this.options.stillAllowed?.() !== false;

  private pressAt(input: { x: number; y: number }): Promise<void> {
    return this.options.relay({ type: "down", x: input.x, y: input.y }, this.stillAllowed);
  }

  private newPress(input: { x: number; y: number }): Press {
    return {
      since: this.timers.now(),
      x: input.x,
      y: input.y,
      capTimer: this.timers.setTimeout(() => this.autoRelease("timed_out"), ERRAND_REMOTE_HOLD_MAX_MS),
      contactTimer: this.contactTimer(),
    };
  }

  private contactTimer(): unknown {
    return this.timers.setTimeout(() => this.autoRelease("lost_contact"), ERRAND_REMOTE_HOLD_CONTACT_MS);
  }

  /** A safety release from a timer. Its failure has no caller to reach; the press has already ended here. */
  private autoRelease(why: "timed_out" | "lost_contact"): void {
    this.enqueue(() => this.release(why)).catch(() => undefined);
  }

  /** Lets go of a held press, if any; returns how long it was held. A failed release still ends the press here. */
  private async release(why: ErrandRemoteHoldEnd): Promise<number | undefined> {
    const press = this.press;
    if (!press) return undefined;
    this.press = undefined;
    this.timers.clearTimeout(press.capTimer);
    this.timers.clearTimeout(press.contactTimer);
    const heldMs = Math.max(0, this.timers.now() - press.since);
    try {
      await this.options.relay({ type: "up", x: press.x, y: press.y });
    } finally {
      this.options.onPressEnded?.(heldMs, why);
    }
    return heldMs;
  }
}

/** The errand card's line after a press the operator made from another device. */
export function describeRemotePress(heldMs: number, why: ErrandRemoteHoldEnd): string {
  const seconds = (heldMs / 1_000).toFixed(1);
  switch (why) {
    case "released":
      return `You pressed and held for ${seconds} s from another device`;
    case "timed_out":
      return `Your press was let go after ${seconds} s, the longest a remote press can last`;
    case "lost_contact":
      return `Your press was let go after ${seconds} s because your device stopped responding`;
    case "ended":
      return `Your press was let go after ${seconds} s when the pause ended`;
  }
}

export type RemoteInputKind = "tap" | "press" | "hand_back";
/** Writes one accepted remote input to the audit log. */
export type RemoteInputAudit = (entry: { errandId: string; actorId: string; kind: RemoteInputKind }) => Promise<void>;

/**
 * A bounded record of each accepted remote press, tap and hand back, with who sent it, in the log and the audit log.
 * Never carries coordinates or page data. The operator's input is not held up by the audit write.
 */
export function logRemoteInput(
  errandId: string,
  actorId: string,
  kind: RemoteInputKind,
  audit?: RemoteInputAudit,
): void {
  // eslint-disable-next-line no-console -- bounded diagnostic; the operator's own input from their other device.
  console.info("[goatcitadel] browser errand remote input", { errandId, actorId, kind });
  audit?.({ errandId, actorId, kind }).catch((error: unknown) => {
    // eslint-disable-next-line no-console -- bounded diagnostic; the input already happened and stays logged above.
    console.warn("[goatcitadel] browser errand remote input was not audited", {
      errandId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
