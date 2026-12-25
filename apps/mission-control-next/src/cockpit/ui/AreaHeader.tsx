import { createContext, useContext, useRef, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { cn } from "../lib/cn";
import { isModifiedClick } from "../lib/modified-click";
import { OverflowTabs } from "./OverflowTabs";
import { HeaderCompactContext } from "./HeaderAction";
import { PhoneControls, PhoneTitle } from "./PhoneAreaHeader";
import { useHeaderCollapse } from "./use-header-collapse";
import { ScopeLine } from "../app/scope-line";
import { cockpitHref } from "../app/cockpit-history";

export interface AreaTab {
  id: string;
  label: string;
  href: string;
}
export interface AreaTabsValue {
  label: string;
  tabs: readonly AreaTab[];
  current: string;
  /** The tab that owns this page, when the page is not a tab itself. The header then leads back to it. */
  parent?: AreaTab;
  navigate: (href: string) => void;
}

export interface AreaHeaderProps {
  title: string;
  /** On a phone it sits behind an info button beside the title. */
  description?: ReactNode;
  /** Extra header content under the description, kept short (one status line). */
  children?: ReactNode;
  /** Use `HeaderAction` and `HeaderActionLabel`, which become icons on a phone. */
  actions?: ReactNode;
  /** Phone only: a second picker beside the area's. */
  phonePicker?: ReactNode;
  /** Phone only: replaces the pickers and workspace line, such as an open search field. */
  phoneRow?: ReactNode;
}

const AreaTabsContext = createContext<AreaTabsValue | null>(null);

/**
 * An area (Inbox, Work, Capabilities, Library, System, Settings) supplies its view tabs here; the page it renders draws them in its
 * AreaHeader, under the page title, so every page reads title row then one tab row in the same column.
 */
export function AreaTabsProvider({ children, ...value }: AreaTabsValue & { children: ReactNode }) {
  return <AreaTabsContext.Provider value={value}>{children}</AreaTabsContext.Provider>;
}

/** A page inside an area page: its header leads back to `parent`, through the page's own `navigate`. */
export function AreaParentProvider({
  parent,
  navigate,
  children,
}: {
  parent?: AreaTab;
  navigate: (href: string) => void;
  children: ReactNode;
}) {
  const area = useContext(AreaTabsContext);
  if (!area || !parent) return <>{children}</>;
  const go = (href: string) => (href === parent.href ? navigate : area.navigate)(href);
  return <AreaTabsContext.Provider value={{ ...area, parent, navigate: go }}>{children}</AreaTabsContext.Provider>;
}

/**
 * The one page header (DESIGN.md › Page anatomy): the h1, a short description and the page's actions (primary action,
 * Refresh when the page needs one) on one row, then the area's tab row. No eyebrow, no second navigation row; the page body uses the same
 * column (`AREA_COLUMN`). Inside an area the description has a fixed two-line slot and `children` (status lines) sit
 * under the tab row, so the tab row does not move between the area's pages.
 *
 * On a phone the title and icon actions share one row, then the section picker and workspace line. Both rows stay at the
 * top; scrolling down fades the second out. It keeps its place, so the content under it never jumps and keyboard focus
 * finds it inside the view, where the browser has no reason to scroll the page.
 *
 * The actions sit at the same place in both layouts, so turning a phone or resizing a window never closes a dialog that
 * an action opened.
 */
export function AreaHeader({ title, description, children, actions, phonePicker, phoneRow }: AreaHeaderProps) {
  const area = useContext(AreaTabsContext);
  const phone = useMediaQuery(RESPONSIVE_QUERIES.phone);
  const controls = useRef<HTMLDivElement>(null);
  const [scrolledDown, expand] = useHeaderCollapse(controls, phone);
  const collapsed = phone && scrolledDown;
  return (
    <>
      <header
        data-area-header=""
        data-collapsed={collapsed || undefined}
        className={phone ? "pointer-events-none sticky top-0 z-20 -mx-4 -mt-4" : "flex flex-col gap-3"}
      >
        <div
          data-header-title-row={phone ? "" : undefined}
          className={
            phone
              ? cn(
                  "pointer-events-auto relative z-10 flex min-h-12 flex-wrap items-center justify-end border-b bg-canvas px-4 pt-1",
                  collapsed ? "border-line-subtle" : "border-transparent",
                )
              : "flex flex-wrap items-start justify-between gap-3"
          }
        >
          {phone ? (
            <PhoneTitle title={title} description={description} area={area} />
          ) : (
            <WideTitle title={title} description={description} area={area}>
              {area ? null : children}
            </WideTitle>
          )}
          {/* min-w-0 max-w-full: a wide action row (search, links, buttons) wraps instead of overflowing. */}
          {actions ? (
            <HeaderCompactContext.Provider value={phone}>
              <div
                className={cn(
                  "flex min-w-0 max-w-full flex-wrap items-center",
                  phone ? "justify-end gap-1" : "shrink-0 gap-2",
                )}
              >
                {actions}
              </div>
            </HeaderCompactContext.Provider>
          ) : null}
        </div>
        {phone ? (
          <PhoneControls
            ref={controls}
            area={area}
            picker={phonePicker}
            row={phoneRow}
            collapsed={collapsed}
            onFocus={expand}
          />
        ) : (
          <>
            {area ? (
              <OverflowTabs label={area.label} tabs={area.tabs} current={area.current} navigate={area.navigate} />
            ) : null}
            {area?.parent ? <BackToParent parent={area.parent} navigate={area.navigate} /> : null}
            {area && children ? <div className="min-w-0">{children}</div> : null}
          </>
        )}
      </header>
      {phone && children ? <div className="min-w-0">{children}</div> : null}
    </>
  );
}

function WideTitle({
  title,
  description,
  area,
  children,
}: Pick<AreaHeaderProps, "title" | "description" | "children"> & { area: AreaTabsValue | null }) {
  return (
    <div className="min-w-0 flex-1 basis-64">
      <h1 className="font-display text-xl font-semibold text-fg">{title}</h1>
      {/* With a tab row, every page of the area gives its description the same two-line slot and puts status lines after
          the tabs, so the tab row stays in one place when you switch tabs instead of moving with each page's text. */}
      {area ? (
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
      ) : null}
      <ScopeLine />
      {children}
    </div>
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
