import type { ReactNode } from "react";

/** How a voice stands, announced when it changes, with its one action beside it. A note is shown but not announced. */
export function VoiceStatusRow({
  children,
  note,
  action,
}: {
  children: ReactNode;
  note?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 max-w-prose flex-1 basis-full space-y-1 sm:basis-64">
        <div role="status" className="space-y-1">
          {children}
        </div>
        {note}
      </div>
      {action}
    </div>
  );
}
