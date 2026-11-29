import type { RuntimeRepairDesktopRestart, RuntimeRepairDesktopRestarts } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";

export const DESKTOP_RESTART_BADGES: Readonly<Record<RuntimeRepairDesktopRestart["action"], StatusPresentation>> = {
  restart: { label: "Restarted", tone: "neutral" },
  give_up: { label: "Gave up", tone: "failed" },
};

export interface PresentedDesktopRestart {
  key: string;
  gaveUp: boolean;
  summary: string;
  badge: StatusPresentation;
  /** "Restart 2 of 3", "After 3 restarts", or an empty string. */
  detail: string;
  at: string;
  /** What the desktop app saw and when, shown only inside TechnicalDetails. */
  technical: Array<[string, string]>;
}

export interface PresentedDesktopRestarts {
  description: string;
  entries: PresentedDesktopRestart[];
  /** Why the list is missing or may be incomplete; empty when it is complete. */
  note: string;
}

const RESTARTED = "GoatCitadel stopped responding, so the desktop app restarted it.";
// After restarts the desktop app gives up at its limit or on a startup failure a restart can't fix: name no cause.
const GAVE_UP = "The desktop app stopped trying to restart GoatCitadel until it was started again.";
// `attempt` counts restarts in the watchdog's window, and its limit is at least 1. So a give-up at 0 can only be a
// startup failure the launcher marked as not worth retrying. Earlier restarts may have fallen out of the window.
const GAVE_UP_AT_START =
  "GoatCitadel couldn't start, and a restart wouldn't help, so the desktop app didn't restart it.";

function presentEntry(entry: RuntimeRepairDesktopRestart, index: number): PresentedDesktopRestart {
  const gaveUp = entry.action === "give_up";
  const detail = gaveUp
    ? entry.attempt > 0
      ? `After ${plural(entry.attempt, "restart")}`
      : ""
    : `Restart ${entry.attempt} of ${entry.maxAttempts}`;
  const technical: Array<[string, string]> = [];
  if (entry.reason) technical.push(["What it saw", entry.reason]);
  technical.push(["Recorded", entry.at]);
  return {
    key: `${entry.at}-${entry.action}-${index}`,
    gaveUp,
    summary: gaveUp ? (entry.attempt > 0 ? GAVE_UP : GAVE_UP_AT_START) : RESTARTED,
    badge: DESKTOP_RESTART_BADGES[entry.action],
    detail,
    at: entry.at,
    technical,
  };
}

/**
 * The desktop app's restarts for System › Repairs, or null when there is nothing to show: an older GoatCitadel, one
 * not started by the Windows app, or no restarts in the window.
 */
export function presentDesktopRestarts(
  restarts: RuntimeRepairDesktopRestarts | undefined,
): PresentedDesktopRestarts | null {
  if (!restarts || restarts.state === "unsupported") return null;
  const description = `When GoatCitadel stopped responding, the Windows app restarted it. Last ${plural(restarts.windowDays, "day")}, newest first.`;
  if (restarts.state === "unreadable") {
    return { description, entries: [], note: "Couldn't read the desktop app's restart log this time." };
  }
  if (!restarts.entries.length && !restarts.skippedLines) return null;
  return {
    description,
    entries: restarts.entries.map(presentEntry),
    note: restarts.skippedLines ? "Some lines in the desktop app's restart log couldn't be read." : "",
  };
}
