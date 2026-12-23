import type { ComponentType } from "react";
import { HealthOverview } from "./HealthOverview";
import { SystemRuntime } from "./SystemRuntime";
import { SpendOverview } from "./SpendOverview";
import { SpendDetails } from "./SpendDetails";
import { SystemWorkers } from "./workers/SystemWorkers";
import { SystemActivity } from "./SystemActivity";
import { SystemSessions } from "./SystemSessions";
import { SystemDashboards } from "./SystemDashboards";
import { SystemDiagnostics } from "./SystemDiagnostics";
import { SystemQuality } from "./SystemQuality";
import { SystemBrowserSessions } from "./SystemBrowserSessions";
import { SystemImprovement } from "./SystemImprovement";
import { SystemRepairs } from "./SystemRepairs";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import { AreaTabsProvider } from "../../ui/AreaHeader";
import { SYSTEM_TABS, systemViewFor, type SystemViewId } from "./system-views";

const TABS = SYSTEM_TABS.map((item) => ({ id: item.id, label: item.label, href: item.path }));

const PAGES: Readonly<Record<SystemViewId, ComponentType>> = {
  health: HealthOverview,
  runtime: SystemRuntime,
  repairs: SystemRepairs,
  dashboards: SystemDashboards,
  activity: SystemActivity,
  sessions: SystemSessions,
  "browser-sessions": SystemBrowserSessions,
  spend: SpendOverview,
  diagnostics: SystemDiagnostics,
  quality: SystemQuality,
  workers: SystemWorkers,
};

export function SystemArea() {
  const { rest, navigate } = useCockpitRoute();
  // The experimental Improvement page is reachable by direct link and belongs to no tab.
  const improvement = rest[0] === "improvement";
  const view = systemViewFor(rest);
  const Page = improvement
    ? SystemImprovement
    : view.id === "spend" && rest[1] === "details"
      ? SpendDetails
      : PAGES[view.id];
  // A saved board already leads back to Dashboards.
  const savedBoard = view.id === "dashboards" && rest.length > 1;
  const parent =
    improvement || savedBoard || view.id === view.tab ? undefined : TABS.find((tab) => tab.id === view.tab);
  return (
    <AreaTabsProvider
      label="System views"
      tabs={TABS}
      current={improvement ? "improvement" : view.tab}
      parent={parent}
      navigate={(href) => navigate(href)}
    >
      <Page />
    </AreaTabsProvider>
  );
}
