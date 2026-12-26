// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sheet } from "../../ui/Sheet";
import { LocalAiSettings } from "./LocalAiSettings";
import { localAiFixture, localAiJob } from "../../../features/native-routes/settings/local-ai.test-support";
const api = vi.hoisted(() => ({
  fetchLocalAiReadiness: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/local-ai", () => api);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeCitadelId: "fixture" }),
}));
vi.mock("../../ui/Sheet", () => ({
  Sheet: ({ open, title, children }: ComponentProps<typeof Sheet>) =>
    open ? <section aria-label={title}>{children}</section> : null,
}));
let container: HTMLDivElement;
let root: Root;
let owner = localAiFixture();
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
async function click(label: string) {
  await act(async () => button(label).click());
}
beforeEach(() => {
  vi.resetAllMocks();
  owner = localAiFixture();
  api.fetchLocalAiReadiness.mockImplementation(async () => structuredClone(owner));
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
const render = () => act(async () => root.render(<LocalAiSettings />));
describe("native Local AI settings", () => {
  it("describes the missing job endpoint when a local runtime is detected", async () => {
    await render();
    expect(container.textContent).toContain("No Local AI job endpoint is registered.");
    expect(container.textContent).toContain("A local runtime was found.");
    expect(container.textContent).not.toContain("Chat has not been tested");
  });

  it("shows fit limitations and read-only hardware evidence without executing model work", async () => {
    await render();
    expect(container.textContent).toContain("GPU memory not measured");
    expect(container.textContent).toContain("Windows, 64-bit");
    expect(container.textContent).not.toContain("win32");
    expect(container.textContent).not.toContain(owner.hardware.checkedAt);
    expect(container.querySelectorAll("pre")).toHaveLength(0);
    await click("Hardware details");
    expect(container.textContent).toContain("does not establish that the host has no GPU");
    expect(container.textContent).toContain("Version command detected");
  });
  it("offers no download or serve request, and no empty jobs list", async () => {
    await render();
    expect([...container.querySelectorAll("button")].filter((item) => /approval/i.test(item.textContent!))).toEqual([]);
    expect(container.textContent).not.toMatch(/approval request/i);
    expect(button("Jobs and endpoints")).toBeUndefined();
    expect(button("Hardware details")).toBeDefined();
  });
  it("links a retained job to its approval in the Inbox", async () => {
    owner.downloads = [localAiJob()];
    window.history.replaceState(
      {},
      "",
      "/settings/models?keep=yes&citadelId=fixture&workspaceId=requested&sessionId=carried&shell=cockpit&shellScope=visit#local-ai",
    );
    await render();
    await click("Jobs and endpoints");
    const link = [...container.querySelectorAll("a")].find((item) => item.textContent === "Review required approval")!;
    const target = new URL(link.href);
    expect(target.pathname).toBe("/inbox");
    expect(target.searchParams.get("approvalId")).toBe("approval-1");
    expect(target.searchParams.get("workspaceId")).toBe("requested");
    expect(target.searchParams.get("keep")).toBe("yes");
    expect(target.searchParams.has("shellScope")).toBe(false);
    expect(target.hash).toBe("#local-ai");
  });
  it("does not claim empty jobs when readiness is malformed", async () => {
    api.fetchLocalAiReadiness.mockResolvedValue({});
    await render();
    expect(container.textContent).toContain("Local AI readiness is incomplete");
    expect(container.textContent).not.toContain("No Local AI job endpoint");
    expect(button("Jobs and endpoints")).toBeUndefined();
  });
  it("keeps failure evidence and bounded retained records readable", async () => {
    owner.downloads = Array.from({ length: 45 }, (_, index) => ({
      ...localAiJob(),
      jobId: `job-${index}`,
      status: "failed",
      error: "Fixture failure",
    }));
    await render();
    await click("Jobs and endpoints");
    expect(container.textContent).toContain("Showing 40 of 45 retained records");
    expect(
      [...container.querySelectorAll("a")].filter((item) => item.textContent === "Review required approval"),
    ).toHaveLength(40);
    expect(container.textContent).toContain("Fixture failure");
    expect(container.textContent).not.toContain("job-44");
  });
  it("keeps every returned model fit selectable in bounded pages without changing the selection", async () => {
    const model = owner.catalog[0]!,
      recommendation = owner.recommendations[0]!;
    owner.catalog = Array.from({ length: 1000 }, (_, index) => ({
      ...model,
      modelId: `model-${index}`,
      label: `Model ${index}`,
      contextTokens: 8192 + index,
    }));
    owner.recommendations = Array.from({ length: 1000 }, (_, index) => ({
      ...recommendation,
      modelId: `model-${index}`,
      reasons: Array.from({ length: 15 }, (_, reason) => `Model ${index} reason ${reason}`),
    }));
    document.body.appendChild(container);
    await render();
    const select = container.querySelector<HTMLSelectElement>("select")!;
    expect(select.value).toBe(JSON.stringify(["model-0", "llama_cpp"]));
    const next = button("Next model fits");
    next.focus();
    for (let page = 0; page < 12; page++) await click("Next model fits");
    expect(container.querySelector("select")).toBe(select);
    expect(document.activeElement).toBe(next);
    expect(select.options.length).toBeLessThanOrEqual(81);
    expect(select.value).toBe(JSON.stringify(["model-0", "llama_cpp"]));
    expect(container.textContent).toContain("Records 961–1000");
    expect(next.disabled).toBe(true);
    expect(api.fetchLocalAiReadiness).toHaveBeenCalledOnce();
    await act(async () => {
      select.value = JSON.stringify(["model-999", "llama_cpp"]);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("Model 999 reason 14");
    expect(container.textContent).toContain("9191");
    await click("Previous model fits");
    expect(select.value).toBe(JSON.stringify(["model-999", "llama_cpp"]));
    expect(
      [...container.querySelectorAll("a")].some((link) => new URL(link.href).searchParams.get("shell") === "classic"),
    ).toBe(false);
  });

  it("pages all 1000 hardware records and preserves complete technical measurements without more reads", async () => {
    const runtime = owner.hardware.runtimes[0]!;
    owner.hardware.gpu = Array.from({ length: 1000 }, (_, index) => ({
      name: `GPU ${index}`,
      vendor: `Vendor ${index}`,
      driverVersion: `Driver ${index}`,
      source: "unknown" as const,
    }));
    owner.hardware.runtimes = Array.from({ length: 1000 }, (_, index) => ({
      ...runtime,
      version: `Runtime ${index}`,
      notes: Array.from({ length: 12 }, (_, note) => `Runtime ${index} note ${note}`),
    }));
    document.body.appendChild(container);
    await render();
    await click("Hardware details");
    const panel = container.querySelector('[aria-label="Local hardware"]')!;
    expect(panel.querySelectorAll("ul")[0]!.children).toHaveLength(40);
    expect(panel.querySelectorAll("ul")[1]!.children).toHaveLength(40);
    const nextGpu = button("Next GPU details");
    nextGpu.focus();
    for (let page = 0; page < 24; page++) await click("Next GPU details");
    expect(document.activeElement).toBe(nextGpu);
    expect(panel.textContent).toContain("GPU records 961–1000 of 1000");
    expect(panel.textContent).toContain("Driver 999");
    expect(panel.textContent).not.toContain("GPU 0");
    for (let page = 0; page < 24; page++) await click("Next Runtime detection");
    expect(panel.textContent).toContain("Runtime 999 note 11");
    expect(panel.querySelectorAll("ul")[1]!.children).toHaveLength(40);
    expect(button("Next Runtime detection").disabled).toBe(true);
    await click("Previous Runtime detection");
    expect(panel.textContent).toContain("Records 921–960");
    expect(api.fetchLocalAiReadiness).toHaveBeenCalledOnce();
  });

  it.each(["Downloads", "Serve jobs", "Registered endpoints"])(
    "pages 1000 %s records and retains their evidence",
    async (label) => {
      const original = window.location.href,
        state = window.history.state;
      window.history.replaceState(
        { retained: "all-local-ai-evidence" },
        "",
        "/settings/models?workspaceId=requested&citadelId=fixture&runId=carried-run&sessionId=carried-session&extra=one&extra=two#local-ai",
      );
      try {
        owner.downloads = Array.from({ length: 1000 }, (_, index) => ({
          ...localAiJob(),
          jobId: `download-${index}`,
          approvalId: `download approval ${index} /?#`,
          artifactPath: `models/download-${index}.gguf`,
          artifactHash: `hash-${index}`,
        }));
        owner.serveJobs = Array.from({ length: 1000 }, (_, index) => ({
          jobId: `serve-${index}`,
          modelId: "fixture-model",
          backend: "llama_cpp",
          status: "requires_approval",
          approvalId: `serve approval ${index}`,
          endpointUrl: `http://localhost:5000/serve-${index}`,
          processId: 5000 + index,
          createdAt: localAiJob().createdAt,
          updatedAt: localAiJob().updatedAt,
        }));
        owner.endpoints = Array.from({ length: 1000 }, (_, index) => ({
          endpointId: `endpoint-${index}`,
          providerId: `provider-${index}`,
          label: `Endpoint ${index}`,
          backend: "llama_cpp",
          baseUrl: `http://localhost:5000/endpoint-${index}`,
          model: "fixture-model",
          smokeStatus: "pending",
          evidenceRef: `endpoint-evidence-${index}`,
          createdAt: localAiJob().createdAt,
          updatedAt: localAiJob().updatedAt,
        }));
        await render();
        await click("Jobs and endpoints");
        const panel = container.querySelector(`[aria-label="${label}"]`)!;
        expect(panel.querySelectorAll("li")).toHaveLength(40);
        const next = button(`Next ${label}`);
        for (let page = 0; page < 24; page++) await act(async () => next.click());
        expect(panel.querySelectorAll("li")).toHaveLength(40);
        expect(panel.textContent).toContain("Records 961–1000");
        expect(next.disabled).toBe(true);
        if (label === "Downloads") {
          expect(panel.textContent).toContain("models/download-999.gguf");
          expect(panel.textContent).toContain("hash-999");
          const links = [...panel.querySelectorAll<HTMLAnchorElement>("a")];
          expect(links).toHaveLength(40);
          const target = new URL(links.at(-1)!.href);
          expect(target.pathname).toBe("/inbox");
          expect(target.searchParams.get("approvalId")).toBe("download approval 999 /?#");
          expect(target.searchParams.getAll("extra")).toEqual(["one", "two"]);
          expect(target.searchParams.get("runId")).toBe("carried-run");
          expect(target.searchParams.get("sessionId")).toBe("carried-session");
          expect(target.hash).toBe("#local-ai");
        } else if (label === "Serve jobs") {
          expect(panel.textContent).toContain("5999");
          expect(panel.textContent).toContain("http://localhost:5000/serve-999");
        } else {
          expect(panel.textContent).toContain("provider-999");
          expect(panel.textContent).toContain("endpoint-evidence-999");
        }
        expect(api.fetchLocalAiReadiness).toHaveBeenCalledOnce();
        expect(window.history.state.retained).toBe("all-local-ai-evidence");
      } finally {
        window.history.replaceState(state, "", original);
      }
    },
  );
});
