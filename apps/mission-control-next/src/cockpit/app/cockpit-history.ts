import { practiceLocation, setPracticeLocation } from "../../features/tutorial/practice-location";
import { resolveCockpitCompatibility } from "./cockpit-compatibility";
import { SHELL_HISTORY_POSITION, SHELL_NAVIGATION_EVENTS } from "../../app/shell-transition";
import { buildConnectorSetupRouteHomes, buildSettingsRouteHomes } from "../areas/settings/settings-route-homes";
import { CONNECTOR_SETUP_PATH } from "./routes";
import {
  COCKPIT_LOCATION_EVENT,
  afterCockpitSheetsClose,
  nextCockpitPosition,
  readCockpitLocation,
} from "./cockpit-back-guard";
import type { CockpitNavigationOptions } from "./cockpit-navigation-context";

export { COCKPIT_LOCATION_EVENT };
const listeners = new Set<() => void>();
let generation = 0;

/**
 * The number of the history entry on show. Each pushed address and each Back or Forward lands on another number; a
 * replace keeps it. A visit is told apart by reading this when a page renders, not by counting events: the browser
 * has already put the entry's state in place before any popstate listener runs, so no listener order can make a
 * render see a stale answer.
 */
export function cockpitHistoryPosition(): number | null {
  const state: unknown = window.history.state;
  const value = state && typeof state === "object" ? (state as Record<string, unknown>)[SHELL_HISTORY_POSITION] : null;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function locationChanged() {
  generation += 1;
  listeners.forEach((listener) => listener());
}

export function subscribeCockpitHistory(listener: () => void) {
  if (listeners.size === 0) {
    for (const name of SHELL_NAVIGATION_EVENTS) window.addEventListener(name, locationChanged);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      for (const name of SHELL_NAVIGATION_EVENTS) window.removeEventListener(name, locationChanged);
    }
  };
}

export function readCockpitHistory() {
  return `${generation}:${readCockpitLocation().href}`;
}

/** Normalize only local native URLs. Preserve record IDs, the full query, and the hash. */
export function cockpitHref(href: string): string | null {
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\")) return null;
  try {
    const resolution = resolveCockpitCompatibility(href);
    const target = new URL(resolution.kind === "native" ? resolution.href : href, "http://cockpit.invalid");
    if (target.origin !== "http://cockpit.invalid" || target.username || target.password) return null;
    if (target.searchParams.getAll("shell").some((shell) => shell !== "cockpit")) return null;
    target.searchParams.set("shell", "cockpit");
    return target.pathname + target.search + target.hash;
  } catch {
    return null;
  }
}

/** The Settings page a path shows: a page's own path, or a section's (`/settings/tools`), which opens on its page. */
function settingsPageOf(pathname: string) {
  const segment = /^\/settings\/([^/]+)$/u.exec(pathname)?.[1];
  const pages = buildSettingsRouteHomes();
  return (
    pages.find((page) => page.id === segment) ??
    pages.find((page) => page.entries.some((entry) => entry.section === segment))
  );
}

/**
 * Settings and Capabilities › Connectors › Advanced setup force-mount their sections. Only a recognized tab on the same
 * actual page stays mounted, whether an address names that page or one of its sections.
 */
export function retainsSettingsPage(from: string, to: string): boolean {
  const sourceHref = cockpitHref(from),
    targetHref = cockpitHref(to);
  if (!sourceHref || !targetHref) return false;
  const source = new URL(sourceHref, "http://cockpit.invalid");
  const target = new URL(targetHref, "http://cockpit.invalid");
  const samePath = source.pathname === target.pathname;
  if (source.search !== target.search || (samePath && source.hash === target.hash)) return false;
  const showsTab = (path: string, entries: readonly { href: string }[]) =>
    entries.some((entry) => {
      const entryHref = new URL(entry.href, "http://cockpit.invalid");
      return entryHref.pathname === path && entryHref.hash === target.hash;
    });
  if (source.pathname === CONNECTOR_SETUP_PATH)
    return samePath && showsTab(CONNECTOR_SETUP_PATH, buildConnectorSetupRouteHomes());
  const page = settingsPageOf(source.pathname);
  return Boolean(
    page && page.id === settingsPageOf(target.pathname)?.id && showsTab(`/settings/${page.id}`, page.entries),
  );
}

/** Internal commit for current reviewed frame/link capabilities and bound canonical Chat synchronization. */
export function commitCockpitNavigation(
  href: string,
  options?: CockpitNavigationOptions,
  isCurrent: () => boolean = () => true,
): boolean {
  if (!isCurrent()) return false;
  const destination = cockpitHref(href);
  if (!destination) return false;
  const { pathname, search, hash } = readCockpitLocation();
  const current = pathname + search + hash;
  const actual = new URL(current, "http://cockpit.invalid");
  actual.searchParams.set("shell", "cockpit");
  if (actual.pathname + actual.search + actual.hash === destination) return false;
  if (afterCockpitSheetsClose(() => commitCockpitNavigation(href, options, isCurrent), options?.replace)) return true;
  if (practiceLocation()) {
    setPracticeLocation(destination);
    return true;
  }
  // A replaced entry keeps its state, position included. A pushed entry is numbered after the shown one.
  if (options?.replace) window.history.replaceState(window.history.state, "", destination);
  else window.history.pushState({ [SHELL_HISTORY_POSITION]: nextCockpitPosition() }, "", destination);
  window.dispatchEvent(new Event(COCKPIT_LOCATION_EVENT));
  return true;
}
