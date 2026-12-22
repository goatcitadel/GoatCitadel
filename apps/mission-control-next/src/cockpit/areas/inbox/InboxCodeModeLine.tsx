import { useRef } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { CodeModeReadiness } from "@goatcitadel/contracts";
import { readinessState, type ReadinessState } from "../chat/useCodeModeReadiness";
import { FeatureOffLink } from "../settings/FeatureOffLink";

const LINES: Readonly<Record<ReadinessState, string>> = {
  checking: "Checking Code Mode…",
  failed: "Couldn't check Code Mode.",
  ready: "Code Mode is on.",
  off: "Code Mode is off, so this code can't run yet.",
  unsupported: "This computer can't run Code Mode.",
};
const SANDBOX_OFF = "The Code Mode restricted sandbox is off, so this code can't run yet.";

/**
 * Whether Code Mode can run the code a Chat request asks for, above that request's decision buttons: why Approve is
 * missing, the switch that brings it back, and a way to ask again. Not a live region; the buttons report a click.
 */
export function InboxCodeModeLine({ query }: { query: UseQueryResult<CodeModeReadiness> }) {
  const lineRef = useRef<HTMLParagraphElement>(null);
  const state = readinessState(query);
  const sandboxOff = state === "off" && query.data?.reason === "sandbox_off";
  const recheck = async (button: HTMLButtonElement) => {
    const latest = readinessState(await query.refetch());
    // The button leaves while a failed check repeats and once Code Mode is ready; focus then stays on this line.
    const active = document.activeElement;
    if (!active || active === document.body || (latest === "ready" && active === button))
      lineRef.current?.focus({ preventScroll: true });
  };
  return (
    <p
      ref={lineRef}
      tabIndex={-1}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fg-secondary outline-none"
    >
      <span>{sandboxOff ? SANDBOX_OFF : LINES[state]}</span>
      {state === "off" ? (
        <FeatureOffLink flag={sandboxOff ? "codeModeHostSandboxEnabled" : "codeModeV1Enabled"} />
      ) : null}
      {state === "checking" || state === "ready" ? null : (
        <button
          type="button"
          className="font-medium text-accent hover:underline"
          onClick={(event) => void recheck(event.currentTarget)}
        >
          {state === "failed" ? "Try again" : "Check again"}
        </button>
      )}
    </p>
  );
}
