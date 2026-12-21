/**
 * The remote hand-over for bot checks: while an errand is paused on one, the operator's phone or another screen may see
 * the errand's page, relay the operator's own pointer to it, and hand it back. `BrowserErrandService` owns the errand
 * and calls these; nothing here runs outside that pause.
 */

import type { ErrandBrowserSession } from "@goatcitadel/policy-engine";
import {
  describeRemotePress,
  ErrandRemotePointer,
  recordRemoteInput,
  type ErrandRemotePointerInput,
  type ErrandRemotePointerResult,
  type RemoteInputAudit,
} from "./errand-remote-pointer.js";

/** The parts of a running errand that the remote hand-over reads and writes. */
export interface RemotePausableErrand {
  view: { errandId: string; state: string; stepText: string; handOverReason?: "sign_in" | "bot_check" };
  stopping: boolean;
  controller: AbortController;
  handBackWaiters: { readonly size: number };
  gate?: { pendingApprovalId(): string | undefined };
  /** While paused on a bot check: the operator's pointer relayed from their phone or another screen. */
  remotePointer?: ErrandRemotePointer;
}

export type RemotePauseRefusal = { ok: false; reason: "not_found" | "not_paused" };
export type RemotePauseLookup<E extends RemotePausableErrand> =
  | { ok: true; errand: E; browser: ErrandBrowserSession }
  | RemotePauseRefusal;

/**
 * The running errand, only while it is paused on a bot check for the operator with no approval waiting: the one state
 * in which the operator's phone may see the page, press on it, or hand it back.
 */
export function findRemotePause<E extends RemotePausableErrand>(
  errand: E | undefined,
  browser: ErrandBrowserSession | undefined,
  errandId: string,
): RemotePauseLookup<E> {
  if (!errand || errand.view.errandId !== errandId || !browser) return { ok: false, reason: "not_found" };
  const paused =
    !errand.stopping &&
    !errand.controller.signal.aborted &&
    !browser.isClosed() &&
    errand.view.state === "waiting_on_you" &&
    errand.view.handOverReason === "bot_check" &&
    errand.handBackWaiters.size > 0 &&
    !errand.gate?.pendingApprovalId() &&
    // The pause's relay names it; a pause without one takes no remote access at all.
    errand.remotePointer !== undefined;
  return paused ? { ok: true, errand, browser } : { ok: false, reason: "not_paused" };
}

/** The errand's page as the operator would see it in the window. */
export async function readRemoteScreen(
  found: RemotePauseLookup<RemotePausableErrand>,
): Promise<RemoteScreen | RemotePauseRefusal> {
  if (!found.ok) return found;
  // findRemotePause only finds a pause that has its relay.
  const pause = found.errand.remotePointer?.pauseId ?? "";
  const before = found.browser.navigationRevision();
  const png = await found.browser.captureForPeople();
  // A page that changed during the capture leaves the image unbound: a press aimed at it is refused.
  return before === found.browser.navigationRevision()
    ? { ok: true, png, pause, page: before }
    : { ok: true, png, pause };
}

/**
 * The page image, the pause it was taken in, and the page revision it shows when that is certain. A press or tap names
 * both; a Hand back names the pause.
 */
export type RemoteScreen = { ok: true; png: Buffer; pause: string; page?: number };

/**
 * One pointer step as a device sends it: its gesture id, and for a press or tap the pause and page revision of the screen
 * image it aimed at.
 */
export type RemotePointerRequest = Omit<ErrandRemotePointerInput, "owner"> & { gesture?: string; pause?: string };

/** The operator's own pointer, sent to the page while the errand is paused on a bot check. */
export async function relayRemotePointer(
  found: RemotePauseLookup<RemotePausableErrand>,
  input: RemotePointerRequest,
  actorId: string,
  audit?: RemoteInputAudit,
): Promise<ErrandRemotePointerResult | { status: "unavailable"; reason: "not_found" | "not_paused" }> {
  if (!found.ok) return { status: "unavailable", reason: found.reason };
  const pointer = found.errand.remotePointer;
  if (!pointer) return { status: "unavailable", reason: "not_paused" };
  const errandId = found.errand.view.errandId;
  // A press or tap is in the audit log before it reaches the page; one that cannot be recorded is not sent.
  // A press belongs to the actor and the gesture that made it: another device can neither drag nor let go of it.
  const { gesture, pause, ...step } = input;
  // A press or tap aimed at another pause's screen (this errand paused before, and its image is stale) fails closed.
  if ((step.type === "down" || step.type === "tap") && pause !== pointer.pauseId) {
    return { status: "refused", reason: "page_changed" };
  }
  const owner = `${actorId}\u0000${gesture ?? ""}`;
  const result = await pointer.apply({ ...step, owner }, (kind) => recordRemoteInput(errandId, actorId, kind, audit));
  if (result.status === "accepted" && input.type === "tap") {
    found.errand.view.stepText = "You tapped the page from another device";
  }
  return result;
}

/**
 * Starts the relay for a bot-check pause (no other pause takes remote input) and returns its cleanup, which lets go of
 * any held press when the pause ends.
 */
export function startRemotePointer(
  errand: RemotePausableErrand,
  browser: ErrandBrowserSession,
  reason: "sign_in" | "bot_check" | "operator",
): () => Promise<void> {
  const relay = browser.relayOperatorPointer?.bind(browser);
  if (reason !== "bot_check" || !relay) return async () => undefined;
  const pointer: ErrandRemotePointer = new ErrandRemotePointer({
    relay,
    // Read where each press or move reaches the page, so input that waited behind a Stop never lands.
    stillAllowed: () =>
      errand.remotePointer === pointer &&
      !errand.stopping &&
      !errand.controller.signal.aborted &&
      errand.view.state === "waiting_on_you" &&
      errand.view.handOverReason === "bot_check",
    pageRevision: () => browser.navigationRevision(),
    onPressEnded: (heldMs, why) => {
      errand.view.stepText = describeRemotePress(heldMs, why);
    },
  });
  errand.remotePointer = pointer;
  return async () => {
    if (errand.remotePointer === pointer) delete errand.remotePointer;
    // Bounded: input stalled ahead of the release cannot hold the pause open.
    if (await pointer.end()) return;
    // The button could not be let go in time, so the page may still hold it down. Retire the window rather than let the
    // errand go on with a held button; the errand ends as it does when its window closes.
    // eslint-disable-next-line no-console -- bounded diagnostic; the window is retired and the errand says so.
    console.warn("[goatcitadel] browser errand remote press could not be let go in time; closing its window", {
      errandId: errand.view.errandId,
    });
    await browser.close().catch(() => undefined);
  };
}

/** What the routes reach: the errand service's remote hand-over, for whichever errand is running. */
export interface RemoteHandOver {
  readScreen(errandId: string): Promise<RemoteScreen | RemotePauseRefusal>;
  relayPointer(
    errandId: string,
    input: RemotePointerRequest,
    actorId: string,
  ): Promise<ErrandRemotePointerResult | { status: "unavailable"; reason: "not_found" | "not_paused" }>;
  /**
   * Asks the paused errand to go on, as Hand back in its window does, once the audit log has it; false when it is not
   * paused on a bot check, or on another pause than `pause` (the one its screen showed). True means the request was taken, not that the errand has resumed: the errand lets go of any
   * held press first and may end instead, which its status shows. Throws `RemoteInputNotRecordedError`, handing nothing back, when the audit write fails.
   */
  handBack(errandId: string, actorId: string, pause: string): Promise<boolean>;
}

export function createRemoteHandOver<E extends RemotePausableErrand>(
  current: () => { errand: E | undefined; browser: ErrandBrowserSession | undefined },
  handBack: (errand: E, browser: ErrandBrowserSession) => void,
  audit?: RemoteInputAudit,
): RemoteHandOver {
  const find = (errandId: string) => {
    const { errand, browser } = current();
    return findRemotePause(errand, browser, errandId);
  };
  return {
    async readScreen(errandId) {
      const found = find(errandId);
      const pause = found.ok ? found.errand.remotePointer : undefined;
      const screen = await readRemoteScreen(found);
      // The capture waits on the window: serve it only if the same pause is still on.
      if (screen.ok) {
        const after = find(errandId);
        if (!after.ok) return after;
        if (after.errand.remotePointer !== pause) return { ok: false, reason: "not_paused" };
      }
      return screen;
    },
    relayPointer: (errandId, input, actorId) => relayRemotePointer(find(errandId), input, actorId, audit),
    async handBack(errandId, actorId, pauseId) {
      const before = find(errandId);
      // Each bot-check pause has its own relay, so it names the pause the operator was looking at.
      const pause = before.ok ? before.errand.remotePointer : undefined;
      if (!pause || pause.pauseId !== pauseId) return false;
      await recordRemoteInput(errandId, actorId, "hand_back", audit);
      // Read again: the pause may have ended, or a new one begun, while the record was written.
      const found = find(errandId);
      if (!found.ok || found.errand.remotePointer !== pause) return false;
      handBack(found.errand, found.browser);
      return true;
    },
  };
}
