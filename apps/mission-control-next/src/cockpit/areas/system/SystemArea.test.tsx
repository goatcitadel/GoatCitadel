// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AreaHeader } from "../../ui/AreaHeader";
import { SystemArea } from "./SystemArea";

const route = vi.hoisted(() => ({ rest: [] as string[], navigate: vi.fn() }));
vi.mock("../../app/use-cockpit-route", () => ({
  useCockpitRoute: () => ({ rest: route.rest, navigate: route.navigate }),
}));
vi.mock("../../app/scope-line", () => ({ ScopeLine: () => null }));
vi.mock("./HealthOverview", () => ({ HealthOverview: () => <AreaHeader title="Health page" /> }));
vi.mock("./SystemRuntime", () => ({ SystemRuntime: () => <AreaHeader title="Runtime page" /> }));
vi.mock("./workers/SystemWorkers", () => ({ SystemWorkers: () => <AreaHeader title="Workers page" /> }));
vi.mock("./SpendDetails", () => ({ SpendDetails: () => <AreaHeader title="Spend details page" /> }));
vi.mock("./SpendOverview", () => ({ SpendOverview: () => <AreaHeader title="Spend page" /> }));
vi.mock("./SystemActivity", () => ({ SystemActivity: () => <AreaHeader title="Activity page" /> }));
vi.mock("./SystemSessions", () => ({ SystemSessions: () => <AreaHeader title="Sessions page" /> }));
vi.mock("./SystemDashboards", () => ({ SystemDashboards: () => <AreaHeader title="Dashboards page" /> }));
vi.mock("./SystemDiagnostics", () => ({ SystemDiagnostics: () => <AreaHeader title="Diagnostics page" /> }));
vi.mock("./SystemQuality", () => ({ SystemQuality: () => <AreaHeader title="Quality page" /> }));
vi.mock("./SystemBrowserSessions", () => ({
  SystemBrowserSessions: () => <AreaHeader title="Browser sessions page" />,
}));
vi.mock("./SystemImprovement", () => ({ SystemImprovement: () => <AreaHeader title="Improvement page" /> }));
vi.mock("./SystemRepairs", () => ({ SystemRepairs: () => <AreaHeader title="Repairs page" /> }));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const tabRow = () => host.querySelector('nav[aria-label="System views"]')!;
const open = (path: string) => {
  route.rest = path.split("/").filter(Boolean).slice(1);
  act(() => root.render(<SystemArea />));
};

it("shows exactly four tabs", () => {
  open("/system/diagnostics");
  expect([...tabRow().querySelectorAll("a")].map((tab) => tab.textContent)).toEqual([
    "Health",
    "Activity",
    "Spend",
    "Diagnostics",
  ]);
});

it.each([
  ["/system", "Health page", "/system"],
  ["/system/runtime", "Runtime page", "/system"],
  ["/system/repairs", "Repairs page", "/system"],
  ["/system/dashboards", "Dashboards page", "/system"],
  ["/system/spend", "Spend page", "/system/spend"],
  ["/system/spend/details", "Spend details page", "/system/spend"],
  ["/system/activity", "Activity page", "/system/activity"],
  ["/system/sessions", "Sessions page", "/system/activity"],
  ["/system/browser-sessions", "Browser sessions page", "/system/activity"],
  ["/system/diagnostics", "Diagnostics page", "/system/diagnostics"],
  ["/system/quality", "Quality page", "/system/diagnostics"],
  ["/system/runtime/workers", "Workers page", "/system/diagnostics"],
  ["/system/runtime/diagnostics", "Diagnostics page", "/system/diagnostics"],
])("opens %s as %s under the tab at %s", (path, title, tab) => {
  open(path);
  expect(host.querySelector("h1")?.textContent).toBe(title);
  const current = tabRow().querySelectorAll('[aria-current="page"]');
  expect(current).toHaveLength(1);
  expect(current[0]!.getAttribute("href")).toBe(tab);
});

it.each([
  ["/system/runtime", "Back to Health", "/system"],
  ["/system/browser-sessions", "Back to Activity", "/system/activity"],
  ["/system/runtime/workers", "Back to Diagnostics", "/system/diagnostics"],
])("leads back from %s", (path, label, parent) => {
  open(path);
  const back = [...host.querySelectorAll("a")].find((link) => link.textContent === label)!;
  expect(back.getAttribute("href")).toBe(`${parent}?shell=cockpit`);
  act(() => back.click());
  expect(route.navigate).toHaveBeenCalledWith(parent);
});

it("offers no way back on a tab's own page, or on a saved board that has its own", () => {
  for (const path of ["/system", "/system/activity", "/system/runtime/diagnostics", "/system/dashboards/board-1"]) {
    open(path);
    expect(host.textContent, path).not.toContain("Back to");
  }
});
