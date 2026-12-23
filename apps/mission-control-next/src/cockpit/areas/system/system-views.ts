/** System's four tabs. Every other System page belongs to one of them. */
export type SystemTab = "health" | "activity" | "spend" | "diagnostics";

export interface SystemView {
  id: string;
  label: string;
  path: string;
  /** The tab that is current on this page. A view whose tab is its own id is a tab. */
  tab: SystemTab;
  /** What the page holds, for its row in the tab's Related pages. */
  about?: string;
}

/** System's pages. The tab row, related pages, search and document title share these labels. */
export const SYSTEM_VIEWS = [
  { id: "health", label: "Health", path: "/system", tab: "health" },
  {
    id: "runtime",
    label: "Runtime",
    path: "/system/runtime",
    tab: "health",
    about: "Local models that GoatCitadel starts and stops",
  },
  {
    id: "repairs",
    label: "Repairs",
    path: "/system/repairs",
    tab: "health",
    about: "Fixes GoatCitadel can make to itself",
  },
  {
    id: "dashboards",
    label: "Dashboards",
    path: "/system/dashboards",
    tab: "health",
    about: "Saved views of your installation",
  },
  { id: "activity", label: "Activity", path: "/system/activity", tab: "activity" },
  {
    id: "sessions",
    label: "Sessions",
    path: "/system/sessions",
    tab: "activity",
    about: "Conversations across every channel, with their controls",
  },
  {
    id: "browser-sessions",
    label: "Browser sessions",
    path: "/system/browser-sessions",
    tab: "activity",
    about: "Browser records and what each one may do",
  },
  { id: "spend", label: "Spend", path: "/system/spend", tab: "spend" },
  { id: "diagnostics", label: "Diagnostics", path: "/system/diagnostics", tab: "diagnostics" },
  {
    id: "quality",
    label: "Quality",
    path: "/system/quality",
    tab: "diagnostics",
    about: "Saved test and evaluation results",
  },
  {
    id: "workers",
    label: "Workers",
    path: "/system/runtime/workers",
    tab: "diagnostics",
    about: "Saved records of remote workers",
  },
] as const satisfies readonly SystemView[];

export type SystemViewId = (typeof SYSTEM_VIEWS)[number]["id"];

export const SYSTEM_TABS: readonly SystemView[] = SYSTEM_VIEWS.filter((view) => view.id === view.tab);

/** The page a System address opens, from the path segments after `/system`. An unknown one opens Health. */
export function systemViewFor(rest: readonly string[]): (typeof SYSTEM_VIEWS)[number] {
  // Runtime diagnostics folded into Diagnostics; old bookmarks keep working.
  const id = rest[0] === "runtime" && (rest[1] === "diagnostics" || rest[1] === "workers") ? rest[1] : rest[0];
  return SYSTEM_VIEWS.find((view) => view.id === id) ?? SYSTEM_VIEWS[0];
}

/** Improvement is experimental: reachable by direct link, not a tab, but its page still needs a title. */
export const SYSTEM_IMPROVEMENT_VIEW = {
  id: "improvement",
  label: "Improvement",
  path: "/system/improvement",
} as const;
