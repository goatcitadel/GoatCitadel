// @vitest-environment happy-dom
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryArea } from "./LibraryArea";
import { LIBRARY_SECTION_LABELS } from "./library-sections";
import { CITADEL_PAGE_LABELS } from "../../../app/route-model";
// Each mocked page draws its AreaHeader, as the real pages do, so the Library tab row renders.
const { areaHeader } = vi.hoisted(() => ({
  areaHeader: async () =>
    (await vi.importActual<typeof import("../../ui/AreaHeader")>("../../ui/AreaHeader")).AreaHeader,
}));
vi.mock("./CapabilityCatalog", async () => {
  const AreaHeader = await areaHeader();
  return {
    CapabilityCatalog: ({ footer }: { footer?: ReactNode | ((search: string) => ReactNode) }) => (
      <div>
        <AreaHeader title="Suggested skills and tools" />
        Capability directory
        {typeof footer === "function" ? footer("") : footer}
      </div>
    ),
  };
});
vi.mock("./MeshCapabilityPublications", () => ({
  MeshCapabilityPublications: ({ workspaceId }: { workspaceId: string }) => (
    <div>mesh publications in {workspaceId}</div>
  ),
}));
vi.mock("../settings/CitadelOverviewSettings", () => ({
  CitadelOverviewSettings: ({ citadelId }: { citadelId: string }) => <p>Overview for {citadelId}</p>,
}));
vi.mock("../settings/CitadelBlueprintSettings", () => ({
  CitadelBlueprintSettings: ({ citadelId }: { citadelId: string }) => <p>Blueprint for {citadelId}</p>,
}));
vi.mock("../settings/CitadelWardsSettings", () => ({
  CitadelWardsSettings: ({ citadelId }: { citadelId: string }) => <p>Wards for {citadelId}</p>,
}));
vi.mock("../settings/CitadelMasonSettings", () => ({
  CitadelMasonSettings: ({ citadelId }: { citadelId: string }) => <p>Mason for {citadelId}</p>,
}));
vi.mock("../settings/CitadelCouncilSettings", () => ({
  CitadelCouncilSettings: ({ citadelId }: { citadelId: string }) => <p>Council for {citadelId}</p>,
}));
vi.mock("../settings/CitadelVaultSettings", () => ({
  CitadelVaultSettings: ({ citadelId }: { citadelId: string }) => <p>Vault for {citadelId}</p>,
}));
vi.mock("./LibraryResources", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryResources: ({ kind, workspaceId }: { kind: string; workspaceId: string }) => (
      <div>
        <AreaHeader title="Resources" />
        {kind} in {workspaceId}
      </div>
    ),
  };
});
vi.mock("../scripts/ScriptsArea", async () => {
  const AreaHeader = await areaHeader();
  return {
    ScriptsArea: () => (
      <div>
        <AreaHeader title="Scripts" />
        scripts page
      </div>
    ),
  };
});
vi.mock("./LibraryAgentsWorkspace", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryAgentsWorkspace: ({ workspaceId }: { workspaceId: string }) => (
      <div>
        <AreaHeader title="Agents" />
        agents in {workspaceId}
      </div>
    ),
  };
});
vi.mock("./LibraryCommunications", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryCommunications: ({ workspaceId }: { workspaceId: string }) => (
      <div>
        <AreaHeader title="Mail" />
        mail in {workspaceId}
      </div>
    ),
  };
});
vi.mock("./LibraryCurator", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryCurator: ({ workspaceId }: { workspaceId: string }) => (
      <div>
        <AreaHeader title="Skill curator" />
        curator in {workspaceId}
      </div>
    ),
  };
});
vi.mock("./LibraryJourney", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryJourney: ({ workspaceId }: { workspaceId: string }) => (
      <div>
        <AreaHeader title="Journey timeline" />
        journey in {workspaceId}
      </div>
    ),
  };
});
vi.mock("./LibraryPromptPacks", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryPromptPacks: ({ workspaceId }: { workspaceId: string }) => (
      <div>
        <AreaHeader title="Prompt packs" />
        prompt packs in {workspaceId}
      </div>
    ),
  };
});
vi.mock("./LibraryKnowledgeWorkspace", async () => {
  const AreaHeader = await areaHeader();
  return {
    LibraryKnowledgeWorkspace: ({ workspaceId }: { workspaceId: string }) => (
      <div>
        <AreaHeader title="Knowledge" />
        knowledge in {workspaceId}
      </div>
    ),
  };
});
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "scoped-workspace", activeCitadelId: "personal" }),
}));
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
async function navigate(path: string) {
  await act(async () => {
    window.history.replaceState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
    root.render(
      <CockpitNavigationProvider>
        <LibraryArea />
      </CockpitNavigationProvider>,
    );
  });
}
describe("native Library prompt packs", () => {
  it("opens prompt packs by their address, under the Agents tab", async () => {
    await navigate("/library/prompt-packs?shell=cockpit");
    expect(container.textContent).toContain("prompt packs in scoped-workspace");
    expect(container.textContent).not.toContain("Capability directory");
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Agents");
    expect(container.textContent).toContain("Back to Agents");
  });
});

const tabs = () => [...container.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Library sections"] a')];

it("shows exactly five tabs, named as their pages are", async () => {
  await navigate("/library/files?shell=cockpit");
  expect(tabs().map((tab) => tab.textContent)).toEqual(["Files", "Memory", "Knowledge", "Agents", "Mail"]);
  for (const tab of tabs()) {
    const section = new URL(tab.href).pathname.split("/")[2] as keyof typeof LIBRARY_SECTION_LABELS;
    expect(tab.textContent).toBe(LIBRARY_SECTION_LABELS[section]);
  }
});

it.each([
  ["/library", "files in scoped-workspace", "Files"],
  ["/library/files", "files in scoped-workspace", "Files"],
  ["/library/artifacts", "artifacts in scoped-workspace", "Files"],
  ["/library/notes", "notes in scoped-workspace", "Files"],
  ["/scripts", "scripts page", "Files"],
  ["/library/memory", "memory in scoped-workspace", "Memory"],
  ["/library/knowledge", "knowledge in scoped-workspace", "Knowledge"],
  ["/library/agents", "agents in scoped-workspace", "Agents"],
  ["/library/shared", "mesh publications in scoped-workspace", "Agents"],
  ["/library?type=proposal", "mesh publications in scoped-workspace", "Agents"],
  ["/library?q=review", "mesh publications in scoped-workspace", "Agents"],
  ["/library/proposal/proposal%3Areview", "Capability directory", "Agents"],
  ["/library/communications", "mail in scoped-workspace", "Mail"],
])("opens %s under the right tab", async (path, content, tab) => {
  await navigate(path);
  expect(container.textContent).toContain(content);
  expect([...container.querySelectorAll('nav [aria-current="page"]')].map((node) => node.textContent)).toEqual([tab]);
});

it("leads back to Agents from the suggested items, and nowhere from the other pages", async () => {
  await navigate("/library/shared");
  const back = [...container.querySelectorAll("a")].find((link) => link.textContent === "Back to Agents")!;
  await act(async () => back.click());
  expect(window.location.pathname).toBe("/library/agents");
  for (const path of ["/library/agents", "/library/notes"]) {
    await navigate(path);
    expect(container.textContent, path).not.toContain("Back to");
  }
});

describe("native Library resource routes", () => {
  it("preserves native Citadel Overview and Blueprint route continuity with exact selected scope", async () => {
    await navigate("/library/citadel-overview?shell=cockpit");
    expect(container.textContent).toContain("Overview for personal");
    expect(container.querySelector("h1")?.textContent).toBe(CITADEL_PAGE_LABELS["citadel-overview"]);
    expect(container.textContent).not.toContain("Capability directory");
    expect(container.querySelector('[aria-current="page"]')).toBeNull();
    // LB-N08: the header names Settings › Citadel as a link, not as plain text.
    const settingsLink = [...container.querySelectorAll("a")].find((link) => link.textContent === "Settings › Citadel");
    expect(settingsLink?.getAttribute("href")).toBe("/settings/citadel?shell=cockpit");
    await navigate("/library/citadel-blueprint?shell=cockpit");
    expect(container.textContent).toContain("Blueprint for personal");
    expect(container.querySelector("h1")?.textContent).toBe("Export/import · Blueprint");
    expect(container.textContent).not.toContain("Capability directory");
    await navigate("/library/citadel-wards?shell=cockpit");
    expect(container.textContent).toContain("Wards for personal");
    expect(container.querySelector('a[href="/library/citadel-wards?shell=classic"]')).toBeNull();
    await navigate("/library/citadel?shell=cockpit");
    expect(container.textContent).toContain("Mason for personal");
    expect(container.querySelector("h1")?.textContent).toBe(CITADEL_PAGE_LABELS.citadel);
    await navigate("/library/citadel-council?shell=cockpit");
    expect(container.textContent).toContain("Council for personal");
    await navigate("/library/citadel-vault?shell=cockpit");
    expect(container.textContent).toContain("Vault for personal");
    expect(container.textContent).not.toContain("Capability directory");
  });
  it("titles a Citadel page with one heading, without a hidden repeat of it (LB-R01)", async () => {
    await navigate("/library/citadel?shell=cockpit");
    const label = CITADEL_PAGE_LABELS.citadel;
    const headings = [...container.querySelectorAll("h1, h2, h3")].filter((heading) => heading.textContent === label);
    expect(headings.map((heading) => heading.tagName)).toEqual(["H1"]);
  });
  it("opens scoped resource tabs and preserves explicit classic management ownership", async () => {
    await navigate("/library/memory?shell=cockpit");
    expect(container.textContent).toContain("memory in scoped-workspace");
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Memory");
    const knowledge = [...container.querySelectorAll("a")].find((link) => link.textContent === "Knowledge")!;
    await act(async () => knowledge.click());
    expect(window.location.pathname).toBe("/library/knowledge");
    expect(window.location.search).toBe("?shell=cockpit");
    expect(container.textContent).toContain("knowledge in scoped-workspace");
  });
  it("keeps exact capability links and unsupported resource suffixes with the existing catalog route owner", async () => {
    await navigate("/library/shared?shell=cockpit");
    expect(container.textContent).toContain("mesh publications in scoped-workspace");
    await navigate("/library/proposal/proposal%3Areview?shell=cockpit");
    expect(container.textContent).toContain("Capability directory");
    expect(container.textContent).not.toContain("mesh publications in");
    expect(window.location.pathname).toBe("/library/proposal/proposal%3Areview");
    await navigate("/library/notes/unknown?shell=cockpit");
    // LB-N10: an unknown Library link says plainly that the page wasn't found and links back to Library.
    expect(container.querySelector("h1")?.textContent).toBe("Page not found");
    expect(container.textContent).toContain("No Library page at this link");
    expect(
      [...container.querySelectorAll("a")].find((link) => link.textContent === "Open Library")?.getAttribute("href"),
    ).toBe("/library?shell=cockpit");
    expect(container.textContent).not.toContain("Capability directory");
    expect(container.textContent).not.toContain("notes in scoped-workspace");
  });
});

it("opens native Mail for the active workspace from its Library section", async () => {
  await navigate("/library/memory?shell=cockpit");
  const mail = [...container.querySelectorAll("a")].find((link) => link.textContent === "Mail")!;
  expect(mail.getAttribute("href")).toBe("/library/communications?shell=cockpit");
  await act(async () => mail.click());
  expect(window.location.pathname).toBe("/library/communications");
  expect(container.textContent).toContain("mail in scoped-workspace");
  expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Mail");
  expect(container.textContent).not.toContain("Capability directory");
  expect(container.textContent).not.toContain("No Library page at this link");
});

it("opens the experimental native curator by direct link without adding it to the section tabs", async () => {
  await navigate("/library/curator?shell=cockpit");
  expect(container.textContent).toContain("curator in scoped-workspace");
  expect(container.querySelector('nav a[href*="/library/curator"]')).toBeNull();
  expect(container.textContent).not.toContain("No Library page at this link");
});

it("opens the experimental native Journey by direct link without adding it to the section tabs", async () => {
  await navigate("/library/journey?shell=cockpit");
  expect(container.textContent).toContain("journey in scoped-workspace");
  expect(container.querySelector('nav a[href*="/library/journey"]')).toBeNull();
});

it("retains shipped direct governance access without adding unsupported menu entries", async () => {
  await navigate("/library/citadel-vault?shell=cockpit");
  expect(container.textContent).toContain("Vault for personal");
  expect(container.textContent).not.toContain("Direct URL only");
  expect(container.querySelector('nav a[href*="citadel-vault"]')).toBeNull();
});

it("reveals direct and history-selected tabs by scrolling only the Library row", async () => {
  const prototype = HTMLElement.prototype;
  const scroll = vi.spyOn(prototype, "scrollIntoView");
  const width = vi.spyOn(prototype, "clientWidth", "get").mockReturnValue(120);
  const tabWidth = vi.spyOn(prototype, "offsetWidth", "get").mockReturnValue(40);
  const offset = vi.spyOn(prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    return this.textContent === "Memory" ? 180 : 260;
  });
  const row = () => container.querySelector<HTMLElement>('nav[aria-label="Library sections"]')!;
  try {
    await navigate("/library/memory?shell=cockpit");
    expect(row().querySelector('[aria-current="page"]')?.textContent).toBe("Memory");
    expect(row().scrollLeft).toBe(100);
    const focused = document.activeElement;
    await navigate("/library/knowledge?shell=cockpit");
    expect(row().querySelector('[aria-current="page"]')?.textContent).toBe("Knowledge");
    expect(row().scrollLeft).toBe(180);
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(focused);
  } finally {
    offset.mockRestore();
    tabWidth.mockRestore();
    width.mockRestore();
    scroll.mockRestore();
  }
});

it("selects the native knowledge route instead of the capability catalog", async () => {
  await navigate("/library/knowledge?shell=cockpit");
  await vi.waitFor(() =>
    expect(container.querySelector('a[href="/library/knowledge?shell=cockpit"]')?.getAttribute("aria-current")).toBe(
      "page",
    ),
  );
  expect(container.textContent).not.toContain("Capability directory");
  expect(container.textContent).toContain("knowledge in scoped-workspace");
});
