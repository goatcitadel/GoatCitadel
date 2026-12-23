import { useId, type ReactNode } from "react";

/**
 * A flat page region (DESIGN.md › Page anatomy): a heading, an optional one-line description and actions, then the
 * content, separated from the region above by a hairline. Use it instead of a bordered card inside the page card.
 */
export function Section({
  title,
  description,
  actions,
  children,
  headingLevel = 2,
  className,
  id,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  headingLevel?: 2 | 3;
  className?: string;
  /** A fragment target. The page scrolls to this region when a link names it. */
  id?: string;
}) {
  const headingId = useId();
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <section
      id={id}
      data-cockpit-scroll-target={id}
      aria-labelledby={headingId}
      className={`border-t border-line-subtle pt-4 first:border-t-0 first:pt-0 ${className ?? ""}`}
    >
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <Heading
            id={headingId}
            className={
              headingLevel === 2
                ? "font-display text-lg font-semibold text-fg"
                : "font-display text-md font-semibold text-fg"
            }
          >
            {title}
          </Heading>
          {description ? <p className="mt-0.5 text-sm text-fg-secondary">{description}</p> : null}
        </div>
        {actions ? <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}
