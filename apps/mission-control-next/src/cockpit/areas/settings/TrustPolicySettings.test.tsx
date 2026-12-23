// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrustPolicySnapshot } from "@goatcitadel/mission-control-shared/api/trust";
import type { Dialog } from "../../ui/Dialog";
import { TrustPolicySettings } from "./TrustPolicySettings";

const api = vi.hoisted(() => ({ fetchTrustPolicySnapshot: vi.fn(), navigate: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/trust", () => ({
  fetchTrustPolicySnapshot: api.fetchTrustPolicySnapshot,
}));
vi.mock("../../app/use-cockpit-route", () => ({ useCockpitRoute: () => ({ navigate: api.navigate }) }));
vi.mock("../../ui/Dialog", () => ({
  Dialog: (props: ComponentProps<typeof Dialog>) =>
    props.open ? (
      <section role="dialog" aria-label={props.title}>
        {props.children}
      </section>
    ) : null,
}));
let root: Root, container: HTMLDivElement, snapshot: TrustPolicySnapshot;
const buttons = () => [...container.querySelectorAll<HTMLButtonElement>("button")];
const button = (label: string) => buttons().find((item) => item.textContent === label)!;
const recordedSkillButton = () =>
  buttons().find((item) => item.querySelector("span")?.textContent === "Recorded skill")!;
async function render() {
  await act(async () => root.render(<TrustPolicySettings />));
  await vi.waitFor(() => expect(button("Refresh trust records").disabled).toBe(false));
}
async function search(value: string) {
  await act(async () => {
    const input = container.querySelector('input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function select(index: number, value: string) {
  await act(async () => {
    const input = container.querySelectorAll("select")[index]!;
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, "", "/settings/safety?shell=cockpit");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("Unexpected Trust mutation or transport"))),
  );
  snapshot = {
    generatedAt: "2026-09-30T12:00:00.000Z",
    readOnly: true,
    mutationSemantics: "none",
    enforcementSources: ["tools.grants", "skills.lifecycle"],
    sources: [{ key: "skills", owner: "skills.lifecycle", status: "available", itemCount: 1 }],
    permissionProfiles: [],
    localOperatorOverrides: [],
    mcpServers: [],
    capabilities: { inspectable: [], callable: [] },
    toolGrants: [
      {
        grantId: "deny-one",
        toolPattern: "shell.*",
        decision: "deny",
        posture: "blocked",
        source: "tools.grants",
        scope: "workspace",
        scopeRef: "workspace-other",
      },
    ],
    skills: [
      {
        skillId: "recorded-skill",
        name: "Recorded skill",
        state: "enabled",
        callable: true,
        posture: "medium_trust_unverified",
        source: "skills.lifecycle",
        declaredMetadata: {
          requiredEnv: [{ name: "SYNTHETIC_KEY", secret: true }],
          stateDirs: [{ path: "state/evidence", writeable: true }],
          dependencies: { tools: ["fs.read"], skillIds: ["dependency-one"], capabilities: ["network"] },
        },
        missingRequiredEnv: ["SYNTHETIC_KEY"],
        bundleWarnings: ["Declared secret needs review"],
      },
    ],
    lastUseEvidence: [
      {
        source: "skills.lifecycle",
        subjectType: "skill",
        subjectId: "recorded-skill",
        runId: "run-exact",
        approvalId: "approval-exact",
        evidenceRef: "evidence-exact",
        usageCount: 0,
      },
    ],
  };
  api.fetchTrustPolicySnapshot.mockImplementation(async () => snapshot);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("native Trust evidence", () => {
  it("filters shared owner evidence by declarations, status and kind without asserting workspace authority", async () => {
    await render();
    expect(container.textContent).toContain("Read-only view of recorded trust");
    expect(container.textContent).not.toContain("current workspace");
    expect(container.textContent).toContain("2 matching rows");
    await search("SYNTHETIC_KEY");
    expect(container.textContent).toContain("1 matching rows");
    await select(0, "needs_review");
    await select(1, "source");
    const inspect = recordedSkillButton();
    await act(async () => inspect.click());
    const detail = container.querySelector('[role="dialog"]')!;
    for (const value of [
      "skill:recorded-skill",
      "run-exact",
      "approval-exact",
      "evidence-exact",
      "0 uses",
      "SYNTHETIC_KEY",
      "state/evidence",
      "dependency-one",
    ])
      expect(detail.textContent).toContain(value);
    expect(detail.textContent).toContain("secret value not shown");
    await act(async () =>
      detail.querySelector<HTMLAnchorElement>('a[href="/capabilities/skills?shell=cockpit"]')!.click(),
    );
    expect(api.navigate).toHaveBeenCalledExactlyOnceWith("/capabilities/skills?shell=cockpit");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("opens a recorded grant on the Tool rules tab, and names that tab", async () => {
    await render();
    const row = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
      entry.textContent?.includes("Settings / Tool rules"),
    )!;
    await act(async () => row.click());
    const link = container.querySelector<HTMLAnchorElement>('[role="dialog"] a')!;
    expect(link.textContent).toBe("Open Settings / Tool rules");
    expect(new URL(link.href).hash).toBe("#tool-grants");
    expect(new URL(link.href).pathname).toBe("/settings/safety");
  });
  it("lists no add-on rows", async () => {
    // A Gateway that still sent add-on records (the cast stands for that older shape) must not put them on the page.
    snapshot = {
      ...snapshot,
      addons: [{ addonId: "legacy-addon", label: "Legacy add-on", status: "installed", posture: "callable" }],
    } as unknown as TrustPolicySnapshot;
    await render();
    expect(container.textContent).toContain("2 matching rows");
    expect(container.textContent).not.toContain("Legacy add-on");
    expect(container.querySelector('a[href="/settings/advanced#addons"]')).toBeNull();
    expect(container.textContent).not.toContain("Settings / Add-ons");
  });
  it("carries native owner scope, query and fragment context without authorizing a mutation", async () => {
    window.history.replaceState(
      { retained: "history" },
      "",
      "/settings/safety?citadelId=citadel-a&workspaceId=workspace-a&runId=run-a&sessionId=session-a&keep=one&keep=two&shell=cockpit#old-evidence",
    );
    await render();
    await act(async () => recordedSkillButton().click());
    const link = container.querySelector<HTMLAnchorElement>('[role="dialog"] a')!;
    const target = new URL(link.href);
    expect(target.pathname).toBe("/capabilities/skills");
    expect(target.searchParams.get("workspaceId")).toBe("workspace-a");
    expect(target.searchParams.get("citadelId")).toBe("citadel-a");
    expect(target.searchParams.get("runId")).toBe("run-a");
    expect(target.searchParams.get("sessionId")).toBe("session-a");
    expect(target.searchParams.getAll("keep")).toEqual(["one", "two"]);
    expect(target.searchParams.has("type")).toBe(false);
    expect(target.hash).toBe("#old-evidence");
    expect(target.searchParams.get("shell")).toBe("cockpit");
    const stateBefore = structuredClone(window.history.state);
    await act(async () => link.click());
    expect(api.navigate).toHaveBeenCalledExactlyOnceWith(link.getAttribute("href"));
    expect(window.history.state).toEqual(stateBefore);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("names Library's Suggested skills and tools as the page that manages a capability record", async () => {
    snapshot.capabilities.inspectable.push({
      capabilityId: "skill:candidate-one",
      kind: "skill",
      category: "community_imported",
      title: "Candidate one",
      summary: "A candidate skill",
      callable: false,
      lifecycleState: "candidate",
      candidateId: "candidate-one",
      posture: "non_callable",
      source: "capabilities.catalog",
    });
    await render();
    const row = buttons().find((item) => item.querySelector("span")?.textContent === "Candidate one")!;
    expect(row.textContent).toContain("Library / Suggested skills and tools");
    expect(row.textContent).not.toContain("Library / Capabilities");
    await act(async () => row.click());
    const link = container.querySelector<HTMLAnchorElement>('[role="dialog"] a')!;
    expect(link.textContent).toBe("Open Library / Suggested skills and tools");
    expect(new URL(link.href).pathname).toBe("/library/shared");
  });
  it("labels partial sources and replaces old posture with unavailable evidence after a failed refresh", async () => {
    snapshot.sources.push({
      key: "capabilities.callable",
      owner: "capabilities.catalog",
      status: "unavailable",
      itemCount: 0,
      error: "Catalog not reachable",
    });
    await render();
    expect(container.textContent).toContain("Partial records");
    expect(container.textContent).toContain("Catalog not reachable");
    await act(async () => recordedSkillButton().click());
    api.fetchTrustPolicySnapshot.mockRejectedValue(new Error("Gateway offline"));
    await act(async () => button("Refresh trust records").click());
    await vi.waitFor(() => expect(container.textContent).toContain("Trust records unavailable"));
    expect(container.querySelector('[aria-label="Trust records"]')).toBeNull();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("not in the latest records");
    expect(container.querySelector('[role="dialog"] a')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps inspection bounded and makes a removed selection explicit on a new snapshot", async () => {
    snapshot.toolGrants = Array.from({ length: 60 }, (_, index) => ({
      grantId: `grant-${index}`,
      toolPattern: `tool.${index}`,
      decision: "deny",
      posture: "blocked",
      source: "tools.grants",
    }));
    await render();
    expect(container.querySelectorAll('[aria-label="Trust records"] > li')).toHaveLength(48);
    await act(async () => button("Show more trust records").click());
    expect(container.querySelectorAll('[aria-label="Trust records"] > li')).toHaveLength(61);
    await act(async () => recordedSkillButton().click());
    snapshot = { ...snapshot, skills: [], lastUseEvidence: [], generatedAt: "2026-09-30T13:00:00.000Z" };
    await act(async () => button("Refresh trust records").click());
    await vi.waitFor(() =>
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain("not in the latest records"),
    );
    expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain("evidence-exact");
  });
  it("rejects an owner response without the read-only contract marker", async () => {
    api.fetchTrustPolicySnapshot.mockResolvedValue({ ...snapshot, mutationSemantics: "write" });
    await render();
    expect(container.textContent).toContain("did not provide the read-only Trust snapshot contract");
    expect(container.querySelector('[aria-label="Trust records"]')).toBeNull();
  });
});
