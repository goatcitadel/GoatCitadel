import { createContext, useContext, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { isModifiedClick } from "../lib/modified-click";
import { OverflowTabs } from "./OverflowTabs";
import { ScopeLine } from "../app/scope-line";
import { cockpitHref } from "../app/cockpit-history";

export interface AreaTab {
  id: string;
  label: string;
  href: string;
}
interface AreaTabsValue {
  label: string;
  tabs: readonly AreaTab[];
  current: string;
  /** The tab that owns this page, when the page is not a tab itself. The header then leads back to it. */
  parent?: AreaTab;
  navigate: (href: string) => void;
}

const AreaTabsContext = createContext<AreaTabsValue | null>(null);

/**
 * An area (Inbox, Work, Capabilities, Library, System, Settings) supplies its view tabs here; the page it renders draws them in its
 * AreaHeader, under the page title, so every page reads title row then one tab row in the same column.
 */
export function AreaTabsProvider({ children, ...value }: AreaTabsValue & { children: ReactNode }) {
  return <AreaTabsContext.Provider value={value}>{children}</AreaTabsContext.Provider>;
}

/**
 * The one page header (DESIGN.md › Page anatomy): the h1, a short description and the page's actions (primary action,
 * Refresh) on one row, then the area's tab row. No eyebrow, no second navigation row; the page body uses the same
 * column (`AREA_COLUMN`). Inside an area the description has a fixed two-line slot and `children` (status lines) sit
 * under the tab row, so the tab row does not move between the area's pages.
 */
export function AreaHeader({
  title,
  description,
  children,
  actions,
}: {
  title: string;
  description?: ReactNode;
  /** Extra header content under the description, kept short (one status line). */
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const area = useContext(AreaTabsContext);
  // With a tab row, every page of the area gives its description the same two-line slot and puts status lines after
  // the tabs, so the tab row stays in one place when you switch tabs instead of moving with each page's text.
  const descriptionSlot = area ? (
    <p
      data-area-description=""
      aria-hidden={description ? undefined : true}
      title={typeof description === "string" ? description : undefined}
      className="mt-1 line-clamp-2 min-h-two-lines max-w-3xl text-base text-fg-secondary"
    >
      {description}
    </p>
  ) : description ? (
    <p data-area-description="" className="mt-1 max-w-3xl text-base text-fg-secondary">
      {description}
    </p>
  ) : null;
  return (
    <header data-area-header="" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        {/* basis-64: on a phone the actions wrap under the title instead of squeezing it into a narrow column. */}
        <div className="min-w-0 flex-1 basis-64">
          <h1 className="font-display text-xl font-semibold text-fg">{title}</h1>
          {descriptionSlot}
          <ScopeLine />
          {area ? null : children}
        </div>
        {/* min-w-0 max-w-full: a wide action row (search, links, buttons) wraps instead of overflowing a phone. */}
        {actions ? (
          <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
      {area ? (
        <OverflowTabs label={area.label} tabs={area.tabs} current={area.current} navigate={area.navigate} />
      ) : null}
      {area?.parent ? <BackToParent parent={area.parent} navigate={area.navigate} /> : null}
      {area && children ? <div className="min-w-0">{children}</div> : null}
    </header>
  );
}

function BackToParent({ parent, navigate }: { parent: AreaTab; navigate: (href: string) => void }) {
  return (
    <a
      href={cockpitHref(parent.href) ?? parent.href}
      onClick={(event) => {
        if (isModifiedClick(event)) return;
        event.preventDefault();
        navigate(parent.href);
      }}
      className="inline-flex min-h-8 items-center gap-2 self-start text-sm font-medium text-accent hover:underline max-sm:min-h-11"
    >
      <ArrowLeft aria-hidden="true" className="size-4" />
      Back to {parent.label}
    </a>
  );
}
