import type { StatusTone } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { cn } from "../../../lib/cn";

const DOT: Readonly<Record<StatusTone, string>> = {
  running: "bg-status-running",
  waiting: "bg-status-waiting",
  done: "bg-status-done",
  failed: "bg-status-failed",
  neutral: "bg-fg-muted",
};

/** Goes with words that say the same. */
export function StatusDot({ tone }: { tone: StatusTone }) {
  return <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", DOT[tone])} />;
}
