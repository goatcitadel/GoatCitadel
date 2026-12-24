import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { DisclosureSummary } from "../../ui/DisclosureSummary";

/**
 * A part of the Knowledge page that stays folded until it is asked for. Its content keeps its own life while folded,
 * so a review it holds can still open. `linked` opens it: what an address leads to in it, or unfinished work. A new
 * target opens it again, even after the operator closed it.
 */
export function LibraryKnowledgeFold({
  id,
  title,
  description,
  linked = false,
  children,
}: {
  /** A fragment target, for links that lead here. */
  id?: string;
  title: string;
  description: string;
  linked?: string | boolean | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(Boolean(linked));
  useEffect(() => {
    if (linked) setOpen(true);
  }, [linked]);
  return (
    <details
      id={id}
      data-cockpit-scroll-target={id}
      open={open}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
      className="group/fold min-w-0 border-t border-line-subtle"
    >
      <DisclosureSummary className="flex min-h-11 cursor-pointer list-none items-start gap-2 py-2.5 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="mt-1 size-4 shrink-0 text-fg-muted transition-transform group-open/fold:rotate-90 motion-reduce:transition-none"
        />
        <div className="grid min-w-0">
          <h2 className="text-base font-semibold text-fg">{title}</h2>
          <span className="text-xs text-fg-muted">{description}</span>
        </div>
      </DisclosureSummary>
      <div className="min-w-0 pb-4 sm:pl-6">{children}</div>
    </details>
  );
}
