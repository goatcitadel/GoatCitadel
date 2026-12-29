import { forwardRef, type ReactNode } from "react";
import { ArrowLeft, Info } from "lucide-react";
import { ScopeLine } from "../app/scope-line";
import { cockpitHref } from "../app/cockpit-history";
import { cn } from "../lib/cn";
import { isModifiedClick } from "../lib/modified-click";
import type { AreaHeaderProps, AreaTabsValue } from "./AreaHeader";
import { OverflowTabs, PICKER_MIN_TABS } from "./OverflowTabs";
import { Popover, PopoverContent, PopoverTrigger } from "./Popover";

const ICON_CONTROL =
  "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-fg-secondary hover:bg-sunken hover:text-fg";

/** `AreaHeader`'s title on a phone: the way back, the h1, and the description behind an info button. */
export function PhoneTitle({
  title,
  description,
  area,
}: Pick<AreaHeaderProps, "title" | "description"> & { area: AreaTabsValue | null }) {
  return (
    <>
      {area?.parent ? <BackArrow parent={area.parent} navigate={area.navigate} /> : null}
      {/* basis-32: a title keeps a readable width; actions that leave it less move to a row of their own. */}
      <div className="flex min-w-0 flex-1 basis-32 items-center">
        <h1 title={title} className="min-w-0 line-clamp-2 wrap-anywhere font-display text-xl font-semibold text-fg">
          {title}
        </h1>
        {description ? <AboutPage>{description}</AboutPage> : null}
      </div>
    </>
  );
}

/** `AreaHeader`'s second row on a phone: the section picker and workspace line, or `row` in their place. */
export const PhoneControls = forwardRef<
  HTMLDivElement,
  {
    area: AreaTabsValue | null;
    picker: ReactNode;
    row: ReactNode;
    collapsed: boolean;
    onFocus: () => void;
  }
>(function PhoneControls({ area, picker, row, collapsed, onFocus }, ref) {
  const strip = Boolean(area && area.tabs.length < PICKER_MIN_TABS);
  return (
    <div
      ref={ref}
      data-header-controls=""
      onFocus={onFocus}
      className={cn(
        "flex bg-canvas px-4 transition duration-200 motion-reduce:transition-none",
        strip ? "flex-col gap-1" : "items-center gap-2 border-b border-line-subtle pb-2",
        collapsed ? "-translate-y-2 opacity-0" : "pointer-events-auto",
      )}
    >
      {row ?? (
        <>
          {strip ? <ScopeLine className="" /> : null}
          {area ? (
            <OverflowTabs
              label={area.label}
              tabs={area.tabs}
              current={area.current}
              navigate={area.navigate}
              pickerClassName={cn("min-w-0 shrink-0", picker ? "max-w-32" : "max-w-44")}
            />
          ) : null}
          {picker}
          {strip ? null : <ScopeLine className="min-w-0 flex-1" />}
        </>
      )}
    </div>
  );
});

function AboutPage({ children }: { children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger aria-label="About this page" className={ICON_CONTROL}>
        <Info aria-hidden="true" className="size-5" />
      </PopoverTrigger>
      <PopoverContent aria-label="About this page" className="cockpit-popover-scroll p-3">
        <p data-area-description="" className="wrap-anywhere text-base text-fg-secondary">
          {children}
        </p>
      </PopoverContent>
    </Popover>
  );
}

function BackArrow({
  parent,
  navigate,
}: Pick<AreaTabsValue, "navigate"> & { parent: { label: string; href: string } }) {
  return (
    <a
      href={cockpitHref(parent.href) ?? parent.href}
      aria-label={`Back to ${parent.label}`}
      onClick={(event) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        navigate(parent.href);
      }}
      className={cn(ICON_CONTROL, "-ml-3")}
    >
      <ArrowLeft aria-hidden="true" className="size-5" />
    </a>
  );
}
