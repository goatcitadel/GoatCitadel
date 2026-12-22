import type { ReactNode } from "react";

/**
 * Where a decision's parts sit: what comes before the buttons, the buttons, and what the bar says about the decision.
 * On its own it is a divided block. `inline`, its buttons join the caller's wrapping line of controls without a divider,
 * and everything it says takes the full width, the status under that line.
 */
export function ApprovalDecisionLayout({
  inline,
  sticky,
  labelledBy,
  preview,
  status,
  children,
}: {
  inline: boolean;
  sticky: boolean;
  /** The id of the heading that joins the group's name. */
  labelledBy?: string;
  preview: ReactNode;
  status: ReactNode;
  children: ReactNode;
}) {
  const groupClass = sticky
    ? "sticky bottom-0 z-10 flex flex-wrap gap-2 border-t border-line-subtle bg-raised py-2"
    : inline
      ? // An open danger review inside the group needs the whole width.
        "flex min-w-0 flex-wrap gap-2 has-[section:not([hidden])]:basis-full"
      : "flex flex-wrap gap-2";
  return (
    <div className={inline ? "contents" : "space-y-2 border-t border-line-subtle pt-3"}>
      {inline ? <div className="basis-full empty:hidden">{preview}</div> : preview}
      <div
        role="group"
        aria-label="Approval decisions"
        {...(labelledBy
          ? { id: `${labelledBy}-decisions`, "aria-labelledby": `${labelledBy}-decisions ${labelledBy}` }
          : {})}
        className={groupClass}
      >
        {children}
      </div>
      {inline ? <div className="order-last basis-full space-y-2 text-sm empty:hidden">{status}</div> : status}
    </div>
  );
}
