// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardingState } from "@goatcitadel/contracts";
import { onboardingFixture } from "../../../features/native-routes/settings/onboarding.test-support";
import { FirstRunStatus } from "./FirstRunStatus";

// The New in 1.0 card reads settings; without preference sources it stays hidden here.
const api = vi.hoisted(() => ({ fetchOnboardingState: vi.fn(), fetchSettings: vi.fn() }));
vi.mock("../../app/use-cockpit-route", () => ({ useCockpitRoute: () => ({ navigate: vi.fn() }) }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ ...api, isApiRequestError: () => false }));
vi.mock("../../ui/NativeOwnerLink", () => ({
  NativeOwnerLink: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

let root: Root, container: HTMLDivElement, client: QueryClient, owner: OnboardingState;
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <FirstRunStatus />
      </QueryClientProvider>,
    ),
  );
}
const rows = () => [...container.querySelectorAll('ol[aria-label="Setup progress"] > li')].map((li) => li.textContent);
beforeEach(() => {
  vi.resetAllMocks();
  owner = onboardingFixture();
  api.fetchOnboardingState.mockImplementation(async () => structuredClone(owner));
  api.fetchSettings.mockResolvedValue({ revision: 1, features: {} });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

describe("Settings › Get started status (ST-03)", () => {
  it("shows a compact status and a link to setup instead of the full first-run page", async () => {
    await render();
    await vi.waitFor(() => expect(rows()).toHaveLength(5));
    expect(rows()).toEqual([
      expect.stringMatching(/^Step 1: Choose a model.*Provider A.*Done$/u),
      expect.stringMatching(/^Step 2: Set up web search.*Current$/u),
      expect.stringMatching(/^Step 3: Choose your safety settings.*Not started$/u),
      expect.stringMatching(/^Step 4: Choose what's on.*Not started$/u),
      expect.stringMatching(/^Step 5: Send a test message.*Not started$/u),
    ]);
    expect(container.textContent).toContain("Setup isn't finished");
    const link = container.querySelector("a")!;
    expect(link.textContent).toBe("Open setup");
    expect(link.getAttribute("href")).toBe("/settings/first-run");
    expect(container.querySelector("h1, nav, select")).toBeNull();
    expect(container.textContent).not.toContain("Exit setup");
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
  it("reports a recorded setup and leaves only the test message open", async () => {
    owner = { ...owner, completed: true, completedAt: "2026-09-30T00:00:00.000Z", completedBy: "operator" };
    await render();
    await vi.waitFor(() => expect(rows()).toHaveLength(5));
    expect(rows()[2]).toMatch(/Tool approval:.*Done$/u);
    expect(rows()[3]).toMatch(/Choose what's on.*Done$/u);
    expect(rows()[4]).toMatch(/Current$/u);
    expect(container.textContent).toContain("Setup is recorded");
    // The remaining step happens in Chat, so the status links there beside the setup link (ST-R06).
    const links = [...container.querySelectorAll("a")].map((item) => [item.textContent, item.getAttribute("href")]);
    expect(links).toEqual([
      ["Open Chat", "/chat"],
      ["Open setup", "/settings/first-run"],
    ]);
  });
  it("says when progress cannot be read and offers a retry", async () => {
    api.fetchOnboardingState.mockRejectedValue(new Error("offline"));
    await render();
    await vi.waitFor(() => expect(container.textContent).toContain("Setup progress is unavailable"));
    expect(container.querySelector("button")?.textContent).toBe("Try again");
    expect(container.querySelector("a")?.textContent).toBe("Open setup");
  });
});
