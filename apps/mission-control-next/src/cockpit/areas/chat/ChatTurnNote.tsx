import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/** The bordered note under an answer that stopped early: an icon, then what happened and the ways on. */
export function ChatTurnNote({
  label,
  icon: Icon,
  tone,
  failureClass,
  children,
}: {
  label: string;
  icon: LucideIcon;
  tone: "failed" | "waiting";
  failureClass?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="note"
      aria-label={label}
      data-failure-class={failureClass}
      className={`flex gap-2 rounded-md border p-3 text-sm text-fg-secondary ${tone === "failed" ? "border-status-failed" : "border-status-waiting"}`}
    >
      <Icon
        aria-hidden="true"
        className={`mt-0.5 size-4 shrink-0 ${tone === "failed" ? "text-status-failed" : "text-status-waiting"}`}
      />
      <div className="min-w-0 space-y-2">{children}</div>
    </div>
  );
}
