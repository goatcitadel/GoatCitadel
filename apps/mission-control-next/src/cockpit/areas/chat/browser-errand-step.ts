import type { BrowserErrandStatus } from "@goatcitadel/mission-control-shared/api/browser-errands";

const HAND_OVER_COPY: Record<NonNullable<BrowserErrandStatus["handOverReason"]>, string> = {
  bot_check:
    "Paused: the site wants to check you're a person. Clear it here or in the browser window, then hand it back, or press Stop.",
  sign_in:
    "Paused: the site needs you to sign in. Sign in in the browser window, then press Hand back there, or press Stop.",
};

/** What a running errand is doing, or what it is waiting on you for. */
export function liveStepCopy(view: BrowserErrandStatus): string {
  if (view.state === "waiting_on_you") {
    return view.handOverReason
      ? HAND_OVER_COPY[view.handOverReason]
      : "Waiting for your decision before the next step.";
  }
  if (view.state === "taken_over") return "Paused so you can use the browser window.";
  return view.stepText || "Getting started…";
}
