import { ChevronLeft, ChevronRight } from "lucide-react";
import { Suspense, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { RESPONSIVE_QUERIES } from "@goatcitadel/mission-control-shared/hooks/responsive-breakpoints";
import { useMediaQuery } from "@goatcitadel/mission-control-shared/hooks/useMediaQuery";
import { readCockpitLocation } from "../../app/cockpit-back-guard";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/Tabs";
import {
  settingsControlTab,
  settingsEntryKey,
  type SettingsIndexEntry,
  type SettingsIndexPage,
} from "./settings-index";
import { preloadSettingsSection } from "./settings-controls";
import { describeReleaseSurfaceStatus } from "../../../app/route-model";
import { useOverflowEdges } from "./use-overflow-edges";
import { isFeatureSwitchHash } from "./feature-switches";
import { isWebSearchKeyAnchor } from "./web-search-state";
import { isMcpOAuthReturnFragment } from "../../../features/native-routes/settings/mcp-oauth-return";
import { isGoogleOAuthReturnFragment } from "../../../features/native-routes/settings/google-oauth-return";

const DEFAULT_SECTIONS: Record<string, string> = {
  models: "providers",
  citadel: "workspaces",
};

/** A bare link to the old runtime section opened on the managed runtime, which is on Server now. */
const SECTION_LINK_TABS: Readonly<Record<string, string>> = { runtime: "server" };

function subscribe(onChange: () => void) {
  for (const event of ["popstate", "hashchange", "goatcitadel:cockpit-location"])
    window.addEventListener(event, onChange);
  return () => {
    for (const event of ["popstate", "hashchange", "goatcitadel:cockpit-location"])
      window.removeEventListener(event, onChange);
  };
}

/** Hash changes must be observed even when the containing cockpit route is unchanged. */
export function useSettingsSectionHash() {
  return useSyncExternalStore(
    subscribe,
    () => readCockpitLocation().hash.slice(1),
    () => "",
  );
}

/** The tab (`settingsEntryKey`) an address opens: the one its hash names, then its section's, then the page's first. */
export function selectedSettingsSection(page: SettingsIndexPage, routeSection: string | undefined, hash: string) {
  // A "turned off" link lands on one feature switch.
  const hashTab = isFeatureSwitchHash(hash)
    ? "features"
    : // A provider sign-in lands on Capabilities › Connectors › Advanced setup; the MCP section must mount so it can
      // hand the result back.
      isMcpOAuthReturnFragment(hash)
      ? "mcp"
      : // Google sign-in lands there too; Integrations mounts the saved connection that finishes it.
        isGoogleOAuthReturnFragment(hash)
        ? "integrations"
        : // A key field's anchor lives inside Web & Search.
          isWebSearchKeyAnchor(hash)
          ? "web-search"
          : settingsControlTab(hash);
  const tabOf = (find: (entry: SettingsIndexEntry) => boolean) => {
    const entry = page.entries.find(find);
    return entry && settingsEntryKey(entry);
  };
  const sectionTab = (section: string | undefined) =>
    section === undefined
      ? undefined
      : (tabOf((entry) => settingsEntryKey(entry) === SECTION_LINK_TABS[section]) ??
        tabOf((entry) => entry.section === section));
  return (
    (hashTab ? tabOf((entry) => settingsEntryKey(entry) === hashTab) : undefined) ??
    tabOf((entry) => entry.anchor === hash) ??
    sectionTab(hash) ??
    sectionTab(routeSection) ??
    DEFAULT_SECTIONS[page.id] ??
    settingsEntryKey(page.entries[0]!)
  );
}

/**
 * A small arrow over one end of a sideways-scrolling section row, shown only while that side hides tabs, so a clipped
 * last tab reads as "more this way" on screens whose scrollbars are hidden. Mouse only: keyboard users move through the
 * tabs with the arrow keys, which already scroll the selected tab into view.
 */
function SectionScrollButton({
  side,
  label,
  host,
}: {
  side: "left" | "right";
  label: string;
  host: RefObject<HTMLDivElement | null>;
}) {
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={`Scroll ${label} sections ${side}`}
      onClick={() => {
        const list = host.current?.querySelector<HTMLElement>('[role="tablist"]');
        if (!list) return;
        const step = Math.round(list.clientWidth * 0.8);
        const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
        list.scrollBy({ left: side === "left" ? -step : step, behavior: reduceMotion ? "instant" : "smooth" });
      }}
      className={`absolute top-0 z-10 flex h-9 w-7 items-center justify-center rounded-md bg-canvas text-fg-secondary hover:text-fg ${
        side === "left" ? "left-0" : "right-0"
      }`}
    >
      <Icon aria-hidden="true" className="size-4" />
    </button>
  );
}

export function SettingsSectionTabs({
  page,
  value,
  onChange,
  pickerInHeader = false,
  children,
}: {
  page: SettingsIndexPage;
  value: string;
  onChange: (entry: SettingsIndexEntry) => void;
  /** The page header holds a section picker on a phone, so the tab row is not repeated there. */
  pickerInHeader?: boolean;
  children: (entry: SettingsIndexEntry) => ReactNode;
}) {
  // Keep visited controls (and unsaved input) without mounting every hidden owner.
  const visited = useRef(new Set<string>());
  visited.current.add(value);
  // A long section row (Citadel has nine) scrolls sideways; the hidden side fades and the selected tab stays in view.
  const root = useRef<HTMLDivElement>(null);
  const phone = useMediaQuery(RESPONSIVE_QUERIES.phone);
  const noTabs = phone && pickerInHeader;
  const edges = useOverflowEdges(root, '[role="tablist"]', `${page.id}:${noTabs}`);
  useEffect(() => {
    root.current
      ?.querySelector('[role="tablist"] [data-state="active"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [value]);
  const discoverable = page.entries.filter((entry) => entry.discoverable);
  if (discoverable.length <= 1) {
    const entry = page.entries.find((item) => settingsEntryKey(item) === value) ?? discoverable[0] ?? page.entries[0];
    return entry ? (
      <section aria-label={entry.tabLabel ?? entry.label} className="mt-3 min-w-0">
        <SectionBody entry={entry}>{children}</SectionBody>
      </section>
    ) : null;
  }
  return (
    <Tabs
      ref={root}
      value={value}
      onValueChange={(tab) => {
        const entry = page.entries.find((item) => settingsEntryKey(item) === tab);
        if (entry) onChange(entry);
      }}
      activationMode="manual"
      className="min-w-0"
    >
      {noTabs ? null : (
        <div className="relative mt-3 min-w-0">
          {edges.start ? <SectionScrollButton side="left" label={page.label} host={root} /> : null}
          {edges.end ? <SectionScrollButton side="right" label={page.label} host={root} /> : null}
          <TabsList
            aria-label={`${page.label} sections`}
            data-overflow-start={edges.start || undefined}
            data-overflow-end={edges.end || undefined}
            className="cockpit-area-tabs cockpit-overflow-fade max-w-full overflow-x-auto"
          >
            {page.entries
              .filter((entry) => entry.discoverable)
              .map((entry) => (
                <TabsTrigger
                  key={settingsEntryKey(entry)}
                  value={settingsEntryKey(entry)}
                  className="shrink-0 whitespace-nowrap"
                  onPointerEnter={() => preloadSettingsSection(entry.section)}
                  onFocus={() => preloadSettingsSection(entry.section)}
                  onPointerDown={() => preloadSettingsSection(entry.section)}
                >
                  {entry.tabLabel ?? entry.label}
                  {entry.releaseStatus === "experimental" ? " · Experimental" : ""}
                </TabsTrigger>
              ))}
          </TabsList>
        </div>
      )}
      {page.entries.map((entry) => (
        <TabsContent
          key={settingsEntryKey(entry)}
          value={settingsEntryKey(entry)}
          forceMount
          // Panels open with a heading or text, not a control, so the tabs pattern keeps them a tab stop.
          tabIndex={0}
          hidden={value !== settingsEntryKey(entry)}
          {...(noTabs ? { role: "group" } : {})}
          aria-label={noTabs ? (entry.tabLabel ?? entry.label) : !entry.discoverable ? entry.label : undefined}
          className="min-w-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent"
        >
          {visited.current.has(settingsEntryKey(entry)) ? <SectionBody entry={entry}>{children}</SectionBody> : null}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** One section's lazy body: its loading line, any release-status note, then the section's controls. */
function SectionBody({
  entry,
  children,
}: {
  entry: SettingsIndexEntry;
  children: (entry: SettingsIndexEntry) => ReactNode;
}) {
  return (
    <Suspense
      fallback={
        <p role="status" className="py-3 text-sm text-fg-muted">
          Loading {entry.tabLabel ?? entry.label}…
        </p>
      }
    >
      {entry.releaseStatus !== "ship" ? (
        <p className="py-2 text-sm text-fg-secondary">
          {describeReleaseSurfaceStatus(entry.releaseStatus)}. {entry.releaseNote}
        </p>
      ) : null}
      {children(entry)}
    </Suspense>
  );
}
