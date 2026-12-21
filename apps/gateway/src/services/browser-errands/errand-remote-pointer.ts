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
  /** Set once a release of this press failed: it now only takes a release, and why it was being let go. */
  releaseFailed?: ErrandRemoteHoldEnd;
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

  /**
   * `record` writes a press or tap to the audit log once it passes the checks here and before it reaches the page; if the
   * write fails, nothing is pressed and the error reaches the caller. Moves and releases are never held up by it.
   */
  public apply(
    input: ErrandRemotePointerInput,
    record?: (kind: "tap" | "press") => Promise<void>,
  ): Promise<ErrandRemotePointerResult> {
    return this.enqueue(() => this.applyNow(input, record));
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

  private async applyNow(
    input: ErrandRemotePointerInput,
    record?: (kind: "tap" | "press") => Promise<void>,
  ): Promise<ErrandRemotePointerResult> {
    if (this.ended) return { status: "refused", reason: "ended" };
    switch (input.type) {
      case "tap":
        if (this.press) return { status: "refused", reason: "already_pressed" };
        await record?.("tap");
        await this.pressAt(input);
        try {
          await this.options.relay({ type: "up", x: input.x, y: input.y });
        } catch (error) {
          // The button is still down: keep it tracked so the safety release or the pause's end lets go of it.
          // Release-only from here: a move retries the release instead of reaching the page.
          this.press = { ...this.newPress(input), releaseFailed: "released" };
          throw error;
        }
        return { status: "accepted" };
      case "down":
        if (this.press) return { status: "refused", reason: "already_pressed" };
        await record?.("press");
        await this.pressAt(input);
        this.press = this.newPress(input);
        return { status: "accepted" };
      case "move": {
        const press = this.press;
        if (!press) return { status: "refused", reason: "not_pressed" };
        if (press.releaseFailed) {
          // Being let go, not held: a move only tries the release again, and the press is over for the operator.
          // A retry that fails reaches the caller: the press is still release-only, and the operator's device keeps it.
          await this.release(press.releaseFailed);
          return { status: "refused", reason: "not_pressed" };
        }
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

  /** A safety release from a timer. On failure the press stays tracked, so a later release or the pause's end retries. */
  private autoRelease(why: "timed_out" | "lost_contact"): void {
    this.enqueue(() => this.release(why)).catch(() => undefined);
  }

  /**
   * Lets go of a held press, if any; returns how long it was held. A release that fails keeps the press tracked (with no
   * timers left to fire again), so the operator's release or the pause's end tries again; the button is never forgotten
   * while it may still be down.
   */
  private async release(why: ErrandRemoteHoldEnd): Promise<number | undefined> {
    const press = this.press;
    if (!press) return undefined;
    this.timers.clearTimeout(press.capTimer);
    this.timers.clearTimeout(press.contactTimer);
    this.press = { ...press, capTimer: undefined, contactTimer: undefined, releaseFailed: press.releaseFailed ?? why };
    await this.options.relay({ type: "up", x: press.x, y: press.y });
    this.press = undefined;
    const heldMs = Math.max(0, this.timers.now() - press.since);
    this.options.onPressEnded?.(heldMs, why);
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
/** Writes one remote input to the audit log. */
export type RemoteInputAudit = (entry: { errandId: string; actorId: string; kind: RemoteInputKind }) => Promise<void>;

/** The audit log could not record a remote input, so it was not sent. */
export class RemoteInputNotRecordedError extends Error {
  public constructor() {
    super("The input could not be recorded in the audit log, so it was not sent. Try again.");
    this.name = "RemoteInputNotRecordedError";
  }
}

/**
 * Records a remote press, tap or hand back, with who sent it, in the audit log and a bounded log line, before it takes
 * effect. Never carries coordinates or page data. If the audit write fails the input is refused, so nothing reaches the
 * page without its record; a release is never recorded here and never waits on it.
 */
export async function recordRemoteInput(
  errandId: string,
  actorId: string,
  kind: RemoteInputKind,
  audit?: RemoteInputAudit,
): Promise<void> {
  try {
    await audit?.({ errandId, actorId, kind });
  } catch (error) {
    // eslint-disable-next-line no-console -- bounded diagnostic; the input was refused and the operator is told so.
    console.warn("[goatcitadel] browser errand remote input was not audited, so it was refused", {
      errandId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new RemoteInputNotRecordedError();
  }
  // eslint-disable-next-line no-console -- bounded diagnostic; the operator's own input from their other device.
  console.info("[goatcitadel] browser errand remote input", { errandId, actorId, kind });
}
