// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RuntimeRecordSections } from "./RuntimeRecordSections";
import { runtimeData } from "./runtime-page.test-data";

const preferences = vi.hoisted(() => ({ showTechnicalDetails: false }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => preferences }));

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  preferences.showTechnicalDetails = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = (data = runtimeData()) =>
  act(() => root.render(<RuntimeRecordSections data={data} workspaceId="workspace-a" />));
const section = (title: string) =>
  [...host.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent === title)!;

it("presents a disabled MCP server as Off and links to its settings", () => {
  render(runtimeData({ mcpServers: [{ serverId: "s", label: "Search", enabled: false, transport: "http" }] }));
  const integrations = section("Integrations");
  expect(integrations.id).toBe("runtime-integrations");
  expect(integrations.textContent).toContain("Off");
  const link = [...integrations.querySelectorAll("a")].find(
    (node) => node.textContent === "Open Capabilities › Advanced setup",
  );
  expect(new URL(link!.href).pathname).toBe("/capabilities/connectors/advanced");
  expect(new URL(link!.href).hash).toBe("#mcp-servers");
});

it("points the server, runtime authority and mesh capabilities at the pages that manage them", () => {
  render();
  const records = section("Runtime records and capabilities");
  const diagnostics = [...records.querySelectorAll("a")].find(
    (node) => node.textContent === "Open System › Diagnostics",
  );
  expect(new URL(diagnostics!.href).pathname).toBe("/system/diagnostics");
  const server = [...records.querySelectorAll("a")].find(
    (node) => node.textContent === "Open System › Diagnostics › GoatCitadel server",
  );
  expect(new URL(server!.href).pathname).toBe("/system/diagnostics");
  expect(new URL(server!.href).hash).toBe("#runtime-server");
  const library = [...records.querySelectorAll("a")].find(
    (node) => node.textContent === "Open Library › Suggested skills and tools",
  );
  expect(new URL(library!.href).pathname).toBe("/library/shared");
});

it("says MCP servers could not be read when that source failed, instead of listing none", () => {
  render(runtimeData({}, ["mcpServers"]));
  expect(section("Integrations").textContent).toContain("MCP servers could not be read.");
});
