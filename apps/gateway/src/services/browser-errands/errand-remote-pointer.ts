/**
 * The operator's own pointer, relayed from their phone or another screen to the errand's page while the errand is
 * paused on a bot check. A press lasts exactly as long as the operator holds it ("press and hold" checks need no special
 * case); a move while pressed drags. Nothing here presses on its own: every press comes from an operator `down`, and the
 * only automatic input is the safety release.
 */

import { randomUUID } from "node:crypto";
import { ErrandPointerStillDownError, type ErrandOperatorPointerEvent } from "@goatcitadel/policy-engine";

/** A press is released after this long even if the operator's device never sends its release. */
export const ERRAND_REMOTE_HOLD_MAX_MS = 20_000;
/** While pressed, the device sends a move at least this often; silence this long releases the press. */
export const ERRAND_REMOTE_HOLD_CONTACT_MS = 3_000;
/** When the pause ends, a held press must be let go within this long, or the errand's window is retired. */
export const ERRAND_REMOTE_END_WAIT_MS = 5_000;

export type ErrandRemotePointerInput = {
  type: "down" | "move" | "up" | "tap";
  x: number;
  y: number;
  /**
   * Who is pressing: the signed-in actor and the gesture their device started. A press is moved and let go only by the
   * gesture that made it; another device or a later gesture gets `not_yours`.
   */
  owner?: string;
  /** For a press or tap: the page revision of the screen image it was aimed at. */
  page?: number;
};

export type ErrandRemotePointerRefusal = "already_pressed" | "not_pressed" | "not_yours" | "page_changed" | "ended";

export type ErrandRemotePointerResult =
  | { status: "accepted"; heldMs?: number }
  | { status: "refused"; reason: ErrandRemotePointerRefusal };

/**
 * Why a press ended: the operator let go, it hit the time cap, their device went quiet, the page it was on changed, or
 * the pause ended.
 */
export type ErrandRemoteHoldEnd = "released" | "timed_out" | "lost_contact" | "page_changed" | "ended";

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
  /** Names this press, so a safety timer armed for it never lets go of a later one. */
  token: number;
  since: number;
  x: number;
  y: number;
  owner?: string;
  /** The page revision the press landed on. */
  page?: number;
  capTimer: unknown;
  contactTimer: unknown;
  /**
   * Set once this press may be down but could not be let go (its release failed, or the press failed and so did letting
   * go of it): it now only takes a release. Says why it was being let go.
   */
  releaseFailed?: ErrandRemoteHoldEnd;
}

export interface ErrandRemotePointerOptions {
  relay(event: ErrandOperatorPointerEvent, stillAllowed?: () => boolean): Promise<void>;
  /** Checked again where a press or move reaches the page: false once the pause has ended. */
  stillAllowed?(): boolean;
  /**
   * The page's current revision, which changes when the errand's page navigates or another page takes over. When given,
   * a press or tap lands only on the revision its screen image showed, and a held press is let go if the page changes.
   */
  pageRevision?(): number;
  /** Told once per press when it ends, however it ended. */
  onPressEnded?(heldMs: number, why: ErrandRemoteHoldEnd): void;
  timers?: ErrandRemotePointerTimers;
}

export class ErrandRemotePointer {
  /**
   * Names the pause this relay serves. The screen carries it, and a press, tap or Hand back must name it, so input aimed at
   * an earlier pause of the same errand fails closed.
   */
  public readonly pauseId: string = randomUUID();
  private press: Press | undefined;
  private nextToken = 0;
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

  /**
   * Ends the relay for good: later input is refused, and a press still held is let go. Resolves true once nothing is
   * held; false if the release failed or did not finish within `ERRAND_REMOTE_END_WAIT_MS` (input stalled ahead of it),
   * so the caller can retire the window instead of waiting on it.
   */
  public end(): Promise<boolean> {
    this.ended = true;
    const letGo = this.enqueue(() => this.release("ended")).then(
      () => true,
      () => false,
    );
    let timer: unknown;
    const gaveUp = new Promise<boolean>((resolve) => {
      timer = this.timers.setTimeout(() => resolve(false), ERRAND_REMOTE_END_WAIT_MS);
    });
    return Promise.race([letGo, gaveUp]).then((ok) => {
      this.timers.clearTimeout(timer);
      return ok && !this.isPressed();
    });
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
      case "tap": {
        if (this.press) return { status: "refused", reason: "already_pressed" };
        if (!this.onPageShown(input.page)) return { status: "refused", reason: "page_changed" };
        await record?.("tap");
        const tapRefused = await this.pressAt(input);
        if (tapRefused) return tapRefused;
        try {
          await this.options.relay({ type: "up", x: input.x, y: input.y });
        } catch (error) {
          // The button is still down: keep it tracked so the safety release or the pause's end lets go of it.
          // Release-only from here: a move retries the release instead of reaching the page.
          this.press = { ...this.newPress(input), releaseFailed: "released" };
          throw error;
        }
        return { status: "accepted" };
      }
      case "down": {
        if (this.press) return { status: "refused", reason: "already_pressed" };
        if (!this.onPageShown(input.page)) return { status: "refused", reason: "page_changed" };
        await record?.("press");
        const pressRefused = await this.pressAt(input);
        if (pressRefused) return pressRefused;
        this.press = this.newPress(input);
        return { status: "accepted" };
      }
      case "move": {
        const press = this.press;
        if (!press) return { status: "refused", reason: "not_pressed" };
        if (press.owner !== input.owner) return { status: "refused", reason: "not_yours" };
        if (press.releaseFailed) {
          // Being let go, not held: a move only tries the release again, and the press is over for the operator.
          // A retry that fails reaches the caller: the press is still release-only, and the operator's device keeps it.
          await this.release(press.releaseFailed);
          return { status: "refused", reason: "not_pressed" };
        }
        if (!this.onPageShown(press.page)) {
          // The page under the press changed: let go there, and say so, rather than drag on another page.
          await this.release("page_changed");
          return { status: "refused", reason: "page_changed" };
        }
        this.timers.clearTimeout(press.contactTimer);
        this.press = { ...press, x: input.x, y: input.y, contactTimer: this.contactTimer(press.token) };
        await this.options.relay({ type: "move", x: input.x, y: input.y }, this.stillOnPage(press.page));
        return { status: "accepted" };
      }
      case "up": {
        if (!this.press) return { status: "refused", reason: "not_pressed" };
        if (this.press.owner !== input.owner) return { status: "refused", reason: "not_yours" };
        // A release-only press lets go where it already was: a new point would drag the held button there first.
        if (!this.press.releaseFailed) this.press = { ...this.press, x: input.x, y: input.y };
        const heldMs = await this.release("released");
        return { status: "accepted", heldMs };
      }
    }
  }

  /** Fails closed once the pause has ended, including for input that waited in the queue meanwhile. */
  private readonly stillAllowed = (): boolean => !this.ended && this.options.stillAllowed?.() !== false;

  /** True when no page check applies, or the page is still the revision given. A missing revision never matches. */
  private onPageShown(page: number | undefined): boolean {
    const revision = this.options.pageRevision;
    return !revision || page === revision();
  }

  /** `stillAllowed`, and the page is still the one the press was aimed at, checked where the input reaches it. */
  private stillOnPage(page: number | undefined): () => boolean {
    return () => this.stillAllowed() && this.onPageShown(page);
  }

  /**
   * Presses on the page. The pause ending or the page changing while the press waited is an expected refusal, answered
   * as one; any other failure reaches the caller.
   */
  private async pressAt(input: ErrandRemotePointerInput): Promise<ErrandRemotePointerResult | undefined> {
    try {
      await this.options.relay({ type: "down", x: input.x, y: input.y }, this.stillOnPage(input.page));
      return undefined;
    } catch (error) {
      // The press failed but its button may still be down: keep it tracked, release-only, so the safety release or the
      // pause's end lets go of it. Before the refusals below, which must not hide a held button.
      if (error instanceof ErrandPointerStillDownError) {
        this.press = { ...this.newPress(input), releaseFailed: "released" };
      }
      if (!this.stillAllowed()) return { status: "refused", reason: "ended" };
      if (!this.onPageShown(input.page)) return { status: "refused", reason: "page_changed" };
      throw error;
    }
  }

  private newPress(input: ErrandRemotePointerInput): Press {
    const token = ++this.nextToken;
    return {
      token,
      since: this.timers.now(),
      x: input.x,
      y: input.y,
      owner: input.owner,
      page: input.page,
      capTimer: this.timers.setTimeout(() => this.autoRelease("timed_out", token), ERRAND_REMOTE_HOLD_MAX_MS),
      contactTimer: this.contactTimer(token),
    };
  }

  private contactTimer(token: number): unknown {
    return this.timers.setTimeout(() => this.autoRelease("lost_contact", token), ERRAND_REMOTE_HOLD_CONTACT_MS);
  }

  /**
   * A safety release from a timer, for the press that armed it only: by the time its turn in the queue comes, that press
   * may be over and a later one held. On failure the press stays tracked, so a later release or the pause's end retries.
   */
  private autoRelease(why: "timed_out" | "lost_contact", token: number): void {
    this.enqueue(async () => (this.press?.token === token ? this.release(why) : undefined)).catch(() => undefined);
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
    case "page_changed":
      return `Your press was let go after ${seconds} s because the page changed`;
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
