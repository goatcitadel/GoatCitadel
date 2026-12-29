import type { ReactNode } from "react";

/** Show progress politely and announce a failed control load immediately, wherever it opened. */
export function DeferredControlStatus({
  failed,
  children,
  className = "text-sm text-fg-muted",
}: {
  failed: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <p role={failed ? "alert" : "status"} className={className}>
      {children}
    </p>
  );
}
