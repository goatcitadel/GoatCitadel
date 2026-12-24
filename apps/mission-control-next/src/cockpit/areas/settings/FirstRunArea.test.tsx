// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OnboardingState } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onboardingFixture } from "../../../features/native-routes/settings/onboarding.test-support";
import { gatewayAuthSettingsFixture } from "../../../features/native-routes/settings/gateway-auth.test-support";
import { __resetOnboardingAttemptsForTests } from "../../../features/native-routes/settings/onboarding-completion-state";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import { getGatewayApiBaseUrl } from "@goatcitadel/mission-control-shared/api/client-core";
import { __resetApprovalModeUncertaintyForTests, retainApprovalModeUncertainty } from "./approval-mode-state";
import { resetSettingsAttempt, settingsAttempt, withSettingsAttemptRead } from "./settings-attempt.test-support";
import { FirstRunArea } from "./FirstRunArea";

const api = vi.hoisted(() => ({
  fetchOnboardingState: vi.fn(),
  completeOnboarding: vi.fn(),
  fetchSettings: vi.fn(),
  checkFirecrawlConnection: vi.fn(),
  patchSettings: vi.fn(),
  fetchChangePlan: vi.fn(),
  fetchChangePlans: vi.fn(),
  navigate: vi.fn(),
  workspace: "workspace-a",
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ ...api, isApiRequestError: () => false }));
vi.mock("@goatcitadel/mission-control-shared/api/web-search-settings", () => ({
  checkFirecrawlConnection: api.checkFirecrawlConnection,
  fetchWebSearchCredentials: async () => ({ items: [] }),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: api.workspace }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/mutation-attempts", async (importOriginal) =>
  withSettingsAttemptRead(
    await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/mutation-attempts")>(),
  ),
);
const guided = vi.hoisted(() => ({ rendered: vi.fn() }));
vi.mock("./CockpitGuidedModelSetup", () => ({
  CockpitGuidedModelSetup: (props: { onEnterChat: () => void; enterChatLabel?: string }) => {
    guided.rendered(props);
    return (
      <button type="button" onClick={props.onEnterChat}>
        Guided model owner ready
      </button>
    );
  },
}));
vi.mock("./LlamaSetupSettings", () => ({
  LlamaSetupSettings: () => <p>Native llama setup editor</p>,
}));
vi.mock("./FirstRunDemo", () => ({
  FirstRunDemo: ({ workspaceId }: { workspaceId: string }) => <p>Local demo for {workspaceId}</p>,
}));
vi.mock("./FirstRunFeatures", () => ({
  FirstRunFeatures: (props: { onDone: (choice: string) => void; onMemorySearchSwitchedOn: () => void }) => (
    <section>
      <h2>Choose what's on</h2>
      <button type="button" onClick={() => props.onDone("skipped")}>
        Skip for now
      </button>
      <button type="button" onClick={() => props.onDone("applied")}>
        Apply choices
      </button>
      <button
        type="button"
        onClick={() => {
          props.onMemorySearchSwitchedOn();
          props.onDone("applied");
        }}
      >
        Apply with memory search
      </button>
    </section>
  ),
}));
vi.mock("./FirstRunModelDownload", () => ({
  FirstRunModelDownload: (props: { active: boolean; start: boolean }) => (
    <p>
      Model download {props.active ? "active" : "idle"} {props.start ? "start" : "wait"}
    </p>
  ),
}));
const { openTutorial } = vi.hoisted(() => ({ openTutorial: vi.fn(() => true) }));
vi.mock("../../../features/tutorial/handoff", () => ({ openTutorial }));
vi.mock("../../app/use-cockpit-route", () => ({ useCockpitRoute: () => ({ navigate: api.navigate }) }));
let owner: OnboardingState, root: Root, container: HTMLDivElement, queryClient: QueryClient;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
async function click(label: string) {
  await act(async () => button(label).click());
}
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <FirstRunArea />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(container.querySelector('nav[aria-label="Setup steps"]')).not.toBeNull());
}
const stepButton = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Setup steps"] button')].find((item) =>
    item.textContent?.includes(label),
  )!;
async function reviewSearch() {
  await act(async () => stepButton("Set up web search").click());
  await click("Skip web search setup");
}
async function safety() {
  await reviewSearch();
  if (button("Skip tutorial")) await click("Skip tutorial");
  await vi.waitFor(() => expect(button("Keep current rule").disabled).toBe(false));
}
/** Keeps the approval rule, then skips the features step that follows it, as Finish now needs both. */
async function keepRule() {
  await click("Keep current rule");
  if (button("Skip for now")) await click("Skip for now");
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
beforeEach(() => {
  vi.resetAllMocks();
  resetSettingsAttempt();
  api.workspace = "workspace-a";
  owner = onboardingFixture();
  api.fetchOnboardingState.mockImplementation(async () => structuredClone(owner));
  api.fetchSettings.mockImplementation(async () => ({
    ...gatewayAuthSettingsFixture(),
    revision: owner.settings.revision,
    toolApprovalMode: owner.settings.toolApprovalMode,
    writeJailRoots: ["C:/workspace"],
    web: {
      firecrawl: {
        enabled: false,
        baseUrl: "http://127.0.0.1:3002",
        defaultReadBackend: "native",
        fallbackToNative: true,
        timeoutMs: 20_000,
      },
      search: { engineOrder: ["duckduckgo", "bing"] },
    },
  }));
  api.completeOnboarding.mockImplementation(async () => {
    owner = { ...owner, completed: true, completedAt: "2026-09-30T12:00:00.000Z", completedBy: "operator" };
    return { state: structuredClone(owner) };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  __resetOnboardingAttemptsForTests();
  __resetSessionDraftsForTests();
  __resetSettingsChangesForTests();
  __resetApprovalModeUncertaintyForTests();
});

describe("native first-run setup", () => {
  it("keeps release-engineering readiness prose out of the first-answer model step", async () => {
    owner = {
      ...owner,
      setupReadiness: {
        ...owner.setupReadiness!,
        items: owner.setupReadiness!.items.map((item) =>
          item.id === "provider" ? { ...item, detail: "Check release evidence before public readiness claims" } : item,
        ),
      },
    };
    await render();
    expect(container.textContent).not.toContain("before public readiness claims");
    expect(container.textContent).not.toContain("Connection verified");
    expect(container.textContent).toContain("Send a Chat message after setup to check the first answer");
  });
  it("continues with an existing ready model without opening provider editors", async () => {
    await render();
    expect(button("Continue setup").disabled).toBe(false);
    await click("Continue setup");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Set up web search");
    expect(container.textContent).toContain("DuckDuckGo, then Bing");
    await click("Continue to safety settings");
    expect(button("Take the tutorial")).toBeDefined();
    await click("Skip tutorial");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose your safety settings");
    expect(api.completeOnboarding).not.toHaveBeenCalled();
  });
  it("step summary renders model and provider on separate lines", async () => {
    await render();
    await click("Continue setup");
    const lines = [...stepButton("Choose a model").querySelectorAll("[data-summary-line]")];
    expect(lines.map((line) => line.textContent)).toEqual(["model-a", "Provider A"]);
    for (const line of lines) {
      expect(line.className).toContain("truncate");
      expect(line.getAttribute("title")).toBe(line.textContent);
    }
  });
  it("reports a failed saved Firecrawl connection before letting setup proceed", async () => {
    const firecrawl = {
      enabled: true,
      baseUrl: "http://192.168.1.20:3002",
      baseUrlAllowlisted: true,
      defaultReadBackend: "firecrawl",
      fallbackToNative: true,
      timeoutMs: 20_000,
    };
    api.fetchSettings.mockImplementation(async () => ({
      ...gatewayAuthSettingsFixture(),
      revision: owner.settings.revision,
      toolApprovalMode: owner.settings.toolApprovalMode,
      writeJailRoots: ["C:/workspace"],
      web: { firecrawl, search: { engineOrder: ["duckduckgo", "bing"] } },
    }));
    api.checkFirecrawlConnection
      .mockResolvedValueOnce({
        status: "unreachable",
        baseUrl: firecrawl.baseUrl,
        message: "Nothing answered at the saved Firecrawl address.",
      })
      .mockResolvedValueOnce({
        status: "ok",
        baseUrl: firecrawl.baseUrl,
        message: "Firecrawl answered and accepted the request.",
      });
    await render();
    await click("Continue setup");
    expect(container.textContent).toContain(firecrawl.baseUrl);
    expect(button("Continue to safety settings")).toBeUndefined();
    await click("Test Firecrawl connection");
    expect(container.textContent).toContain("Nothing answered at the saved Firecrawl address.");
    expect(button("Skip web search setup")).toBeDefined();
    expect(button("Continue to safety settings")).toBeUndefined();
    await click("Test Firecrawl connection");
    expect(container.textContent).toContain("Firecrawl answered and accepted the request.");
    await click("Continue to safety settings");
    expect(button("Take the tutorial")).toBeDefined();
    expect(api.patchSettings).not.toHaveBeenCalled();
  });
  it("does not continue when the fresh model read loses readiness", async () => {
    await render();
    owner = {
      ...owner,
      setupReadiness: {
        ...owner.setupReadiness!,
        items: owner.setupReadiness!.items.map((item) =>
          item.id === "provider" ? { ...item, status: "blocked" as const } : item,
        ),
      },
    };
    await click("Continue setup");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose a model");
    expect(button("Continue setup").disabled).toBe(true);
    expect(container.querySelector("#first-run-finish-prerequisite")?.textContent).toContain("Connect a provider");
    expect(api.completeOnboarding).not.toHaveBeenCalled();
  });
  it("continues a fresh model check when only the same-workspace settings editor refreshes", async () => {
    await render();
    const fresh = deferred<OnboardingState>();
    api.fetchOnboardingState.mockReturnValueOnce(fresh.promise);
    await click("Continue setup");
    const saved = await api.fetchSettings();
    await act(async () => {
      queryClient.setQueryData(["system", "settings-governed"], { ...saved, revision: saved.revision + 1 });
    });
    await act(async () => fresh.resolve(owner));
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Set up web search");
  });
  it("finish waits for the features step", async () => {
    await render();
    await safety();
    await click("Keep current rule");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose what's on");
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    expect(container.querySelector("#first-run-finish-prerequisite")?.textContent).toContain("Choose what's on");
    await click("Skip for now");
    expect(button("Finish setup and open Chat").disabled).toBe(false);
    expect(stepButton("Choose what's on").textContent).toContain("Skipped. Your current choices stay in force.");
  });
  it("opens on the features step from the New in 1.0 card and dismisses the card when done", async () => {
    owner = { ...owner, completed: true, completedAt: "2026-09-30T12:00:00.000Z", completedBy: "operator" };
    window.localStorage.clear();
    window.location.hash = "#features";
    try {
      await render();
      expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose what's on");
      await click("Skip for now");
      const keys = Object.keys(window.localStorage);
      expect(keys.some((key) => key.startsWith("goatcitadel.cockpit.first-run-features-card.dismissed.v1"))).toBe(true);
      expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Send a test message");
    } finally {
      window.location.hash = "";
    }
  });
  it("an applied choice reviews the approval rule again before Finish", async () => {
    await render();
    await safety();
    await click("Keep current rule");
    await click("Apply choices");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose your safety settings");
    expect(container.textContent).toContain("Your feature choices are applied.");
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    await vi.waitFor(() => expect(button("Keep current rule").disabled).toBe(false));
    await click("Keep current rule");
    expect(button("Skip for now")).toBeUndefined();
    expect(button("Finish setup and open Chat").disabled).toBe(false);
    expect(stepButton("Choose what's on").textContent).toContain("Your choices are applied.");
  });
  it("keeps the memory search model download on screen after the features step", async () => {
    await render();
    expect(container.textContent).toContain("Model download idle wait");
    await safety();
    await click("Keep current rule");
    await click("Apply with memory search");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose your safety settings");
    expect(container.textContent).toContain("Model download idle start");
  });
  it("explains pending completion and prevents a duplicate Finish", async () => {
    await render();
    await safety();
    await keepRule();
    const response = deferred<{ state: OnboardingState; appliedAt: string }>();
    api.completeOnboarding.mockReturnValueOnce(response.promise);
    await click("Finish setup and open Chat");
    expect(button("Confirming setup…").disabled).toBe(true);
    expect(container.querySelector("#first-run-finish-prerequisite")?.textContent).toContain("Wait for GoatCitadel");
    expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
    owner = { ...owner, completed: true, completedAt: "2026-09-30T12:00:00.000Z", completedBy: "operator" };
    await act(async () => response.resolve({ state: owner, appliedAt: owner.completedAt! }));
  });
  it("offers the tutorial when the guided model is ready", async () => {
    await render();
    expect(container.textContent).not.toContain("Guided model owner ready");
    await click("Use a cloud provider");
    expect(button("Guided model owner ready")).toBeDefined();
    expect(guided.rendered).toHaveBeenCalledWith(expect.objectContaining({ enterChatLabel: "Continue setup" }));
    await click("Advanced: edit provider profiles");
    expect(api.navigate).toHaveBeenCalledWith("/settings/models#providers");
    await click("Guided model owner ready");
    await click("Skip web search setup");
    expect(button("Take the tutorial")).toBeDefined();
    await click("Skip tutorial");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Choose your safety settings");
    expect(button("Open Chat")).toBeUndefined();
    expect(api.completeOnboarding).not.toHaveBeenCalled();
  });

  it("points to the one llama.cpp owner instead of mounting another copy (ST-08)", async () => {
    await render();
    const link = [...container.querySelectorAll("a")].find((item) => item.textContent === "Models › Local AI")!;
    expect(link.getAttribute("href")).toBe("/settings/models#local-ai");
    expect(container.textContent).toContain("To run a local model instead, llama.cpp setup is on");
    expect(container.textContent).not.toContain("Native llama setup editor");
  });
  it("starts the opted-in tutorial after the existing setup completion", async () => {
    openTutorial.mockReturnValue(true);
    await render();
    await click("Continue setup");
    await click("Skip web search setup");
    await click("Take the tutorial");
    expect(openTutorial).not.toHaveBeenCalled();
    await keepRule();
    await click("Finish setup and start tutorial");
    expect(api.completeOnboarding).toHaveBeenCalledExactlyOnceWith("operator");
    expect(openTutorial).toHaveBeenCalledOnce();
    expect(api.navigate).not.toHaveBeenCalled();
  });
  it("keeps Chat available when the tutorial handoff cannot be written", async () => {
    openTutorial.mockReturnValueOnce(false).mockReturnValueOnce(true);
    await render();
    await click("Continue setup");
    await click("Skip web search setup");
    await click("Take the tutorial");
    await keepRule();
    await click("Finish setup and start tutorial");
    expect(container.textContent).toContain("The tutorial could not start.");
    expect(button("Open Chat to send a test message").disabled).toBe(false);
    await click("Try again");
    expect(openTutorial).toHaveBeenCalledTimes(2);
    expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
  });
  it("requires fresh safety review then exact owner completion before Chat", async () => {
    await render();
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    expect(container.querySelector("#first-run-finish-prerequisite")?.textContent).toContain(
      "Review web search settings",
    );
    // The always-present prerequisite describes the disabled button; it is not a live region.
    expect(button("Finish setup and open Chat").getAttribute("aria-describedby")).toBe("first-run-finish-prerequisite");
    expect(container.querySelector("#first-run-finish-prerequisite")?.hasAttribute("role")).toBe(false);
    await safety();
    await keepRule();
    expect(api.fetchOnboardingState).toHaveBeenCalledTimes(2);
    expect(api.patchSettings).not.toHaveBeenCalled();
    expect(button("Finish setup and open Chat").disabled).toBe(false);
    await click("Finish setup and open Chat");
    expect(api.completeOnboarding).toHaveBeenCalledExactlyOnceWith("operator");
    expect(api.fetchOnboardingState).toHaveBeenCalledTimes(4);
    expect(api.navigate).toHaveBeenCalledExactlyOnceWith("/chat");
  });
  it("surfaces known setup issues and keeps a direct visit to Safety from skipping web setup", async () => {
    owner = {
      ...owner,
      setupReadiness: {
        ...owner.setupReadiness!,
        items: [
          ...owner.setupReadiness!.items,
          { id: "outbound_allowlist", label: "Outbound allowlist", status: "needs_input", detail: "", value: "" },
          { id: "release_proof", label: "Release proof", status: "unknown", detail: "", value: "" },
        ],
      },
    };
    await render();
    expect(container.textContent).toContain("Setup checks that need attention");
    expect(container.textContent).toContain("Review the outbound allowlist before using network tools");
    expect(container.textContent).not.toContain("Release proof");
    await act(async () => stepButton("Choose your safety settings").click());
    await click("Skip tutorial");
    await vi.waitFor(() => expect(button("Keep current rule").disabled).toBe(false));
    await keepRule();
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    await reviewSearch();
    await vi.waitFor(() => expect(button("Finish setup and open Chat").disabled).toBe(false));
  });
  it("requires a new review when the saved search order changes", async () => {
    await render();
    await click("Continue setup");
    await click("Continue to safety settings");
    await click("Skip tutorial");
    await keepRule();
    expect(button("Finish setup and open Chat").disabled).toBe(false);
    const saved = await api.fetchSettings();
    api.fetchSettings.mockResolvedValue({
      ...saved,
      web: { ...saved.web, search: { engineOrder: ["bing", "duckduckgo"] } },
    });
    await click("Refresh checks");
    await vi.waitFor(() => expect(button("Finish setup and open Chat").disabled).toBe(true));
    expect(container.querySelector("#first-run-finish-prerequisite")?.textContent).toContain("Review web search");
  });
  it("keeps completion disabled for a changed draft and never permits prompt skipping", async () => {
    await render();
    await safety();
    await keepRule();
    // Finishing the features step moved on; go back to Safety to change the rule there.
    await act(async () => stepButton("Choose your safety settings").click());
    const select = container.querySelector("select")!;
    expect(select.querySelector<HTMLOptionElement>('option[value="bypass"]')!.disabled).toBe(true);
    await act(async () => {
      select.value = "approve_risky";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    expect(button("Keep current rule").disabled).toBe(true);
    expect(api.completeOnboarding).not.toHaveBeenCalled();
  });
  it("does not accept a late safety read after moving away and back", async () => {
    await render();
    await safety();
    const read = deferred<OnboardingState>();
    api.fetchOnboardingState.mockReturnValueOnce(read.promise);
    await act(async () => button("Keep current rule").click());
    await act(async () =>
      [...container.querySelectorAll("button")].find((item) => item.textContent?.includes("Step 1"))!.click(),
    );
    await act(async () =>
      [...container.querySelectorAll("button")].find((item) => item.textContent?.includes("Step 2"))!.click(),
    );
    await act(async () => read.resolve(owner));
    expect(button("Finish setup and open Chat").disabled).toBe(true);
  });
  it("withholds cached setup authority when its owner refresh fails", async () => {
    await render();
    api.fetchOnboardingState.mockRejectedValueOnce(new Error("owner unavailable"));
    await click("Refresh checks");
    await vi.waitFor(() => expect(container.textContent).toContain("Setup state unavailable"));
    expect(container.textContent).not.toContain("Configured for a first send");
    expect(api.completeOnboarding).not.toHaveBeenCalled();
  });
  it("settles an approval-rule save that was not confirmed when checks are refreshed", async () => {
    // A lost answer left the rule unconfirmed; the Gateway has since answered that it was saved.
    retainApprovalModeUncertainty({
      message: "GoatCitadel didn't answer, so this save isn't confirmed yet.",
      submitted: owner.settings.toolApprovalMode,
      baseRevision: owner.settings.revision - 1,
      previous: owner.settings.toolApprovalMode,
      installation: getGatewayApiBaseUrl(),
      checking: false,
    });
    api.fetchChangePlans.mockResolvedValue({ items: [] });
    await render();
    expect(container.textContent).toContain("Your last approval-rule save isn't confirmed yet.");
    expect(container.textContent).not.toContain("Resolve the pending or uncertain approval-rule save");
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    await click("Refresh checks");
    await vi.waitFor(() =>
      expect(container.textContent).not.toContain("Your last approval-rule save isn't confirmed yet."),
    );
    expect(container.textContent).not.toContain("Resolve the pending or uncertain approval-rule save");
    // Nothing holds Finish any more: once the current rule is reviewed, it can be pressed.
    await safety();
    await keepRule();
    await vi.waitFor(() => expect(button("Finish setup and open Chat").disabled).toBe(false));
  });
  it("releases Finish when the Gateway never received the unconfirmed approval-rule save", async () => {
    retainApprovalModeUncertainty({
      message: "GoatCitadel didn't answer, so this save isn't confirmed yet.",
      // Not the saved rule, so the settings read cannot settle it; the Gateway has no record of the request.
      submitted: owner.settings.toolApprovalMode === "approve_all" ? "approve_risky" : "approve_all",
      baseRevision: owner.settings.revision,
      previous: owner.settings.toolApprovalMode,
      installation: getGatewayApiBaseUrl(),
      transport: {
        attemptKey: settingsAttempt.key,
        method: "PATCH",
        routePattern: "/api/v1/settings",
        installation: getGatewayApiBaseUrl(),
      },
      checking: false,
    });
    settingsAttempt.read.mockResolvedValue({ status: "absent" });
    api.fetchChangePlans.mockResolvedValue({ items: [] });
    await render();
    expect(container.textContent).toContain("Your last approval-rule save isn't confirmed yet.");
    await click("Refresh checks");
    await vi.waitFor(() =>
      expect(container.textContent).not.toContain("Your last approval-rule save isn't confirmed yet."),
    );
    expect(container.textContent).not.toContain("Resolve the pending or uncertain approval-rule save");
    await safety();
    await keepRule();
    await vi.waitFor(() => expect(button("Finish setup and open Chat").disabled).toBe(false));
  });
  it("keeps Finish held while the unconfirmed approval-rule save still cannot be checked", async () => {
    retainApprovalModeUncertainty({
      message: "GoatCitadel didn't answer, so this save isn't confirmed yet.",
      // Not the saved rule, so reading the settings cannot settle it; the open changes are unreadable too.
      submitted: owner.settings.toolApprovalMode === "approve_all" ? "approve_risky" : "approve_all",
      baseRevision: owner.settings.revision - 1,
      previous: owner.settings.toolApprovalMode,
      installation: getGatewayApiBaseUrl(),
      checking: false,
    });
    api.fetchChangePlans.mockRejectedValue(new Error("offline"));
    await render();
    await click("Refresh checks");
    await vi.waitFor(() => expect(button("Refresh checks").disabled).toBe(false));
    expect(container.textContent).toContain("Your last approval-rule save isn't confirmed yet.");
    expect(button("Finish setup and open Chat").disabled).toBe(true);
  });
  it("preserves an uncertain completion lock after a native remount", async () => {
    api.completeOnboarding.mockRejectedValue(new Error("response lost"));
    await render();
    await safety();
    await keepRule();
    await click("Finish setup and open Chat");
    expect(container.textContent).toContain("Setup completion is uncertain");
    await act(async () => root.render(null));
    await render();
    expect(container.textContent).toContain("Setup completion is uncertain");
    expect(button("Finish setup and open Chat").disabled).toBe(true);
    expect(api.navigate).not.toHaveBeenCalled();
    expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
  });
  it("shows only canonical first-task verification after returning from Chat", async () => {
    owner = {
      ...owner,
      completed: true,
      completedAt: "2026-09-30T00:00:00.000Z",
      completedBy: "operator",
      firstTask: {
        status: "verified",
        checkedAt: "2026-09-30T00:00:00.000Z",
        completedAt: "2026-09-30T00:00:00.000Z",
        sessionId: "s",
        turnId: "t",
        providerId: "provider-a",
        model: "model-a",
      },
    };
    await render();
    expect(stepButton("Choose your safety settings").textContent).toContain("Done");
    expect(stepButton("Send a test message").textContent).toContain("Done");
    await act(async () => stepButton("Send a test message").click());
    expect(container.textContent).toContain("Your first Chat answer is recorded");
    expect(button("Finish setup and open Chat")).toBeUndefined();
  });
  it("opens a recorded setup on the test message, with finished steps collapsed to summaries (VR-05)", async () => {
    owner = { ...owner, completed: true, completedAt: "2026-09-30T00:00:00.000Z", completedBy: "operator" };
    await render();
    const steps = [...container.querySelectorAll('nav[aria-label="Setup steps"] button')];
    expect(steps.map((step) => step.getAttribute("aria-current"))).toEqual([null, null, null, null, "step"]);
    expect(steps[0]?.textContent).toContain("DoneChoose a modelmodel-a · Provider A");
    expect(stepButton("Choose your safety settings").textContent).toContain("Tool approval:");
    expect(stepButton("Choose what's on").textContent).toContain("Open to review what's on.");
    expect(stepButton("Send a test message").textContent).toContain("Current");
    expect(button("Continue setup")).toBeUndefined();
    expect(container.textContent).not.toContain("Setup is already recorded");
    const primaries = [...container.querySelectorAll("button")].filter((item) => item.className.includes("bg-accent"));
    expect(primaries.map((item) => item.textContent)).toEqual(["Open Chat to send a test message"]);
    // The primary sits in the action row beside Refresh checks (ST-N04).
    expect(button("Open Chat to send a test message")!.parentElement).toBe(button("Refresh checks")!.parentElement);
    await click("Open Chat to send a test message");
    expect(api.navigate).toHaveBeenCalledExactlyOnceWith("/chat");
  });
  it("explains why the test message waits for setup (ST-18)", async () => {
    await render();
    await act(async () => stepButton("Send a test message").click());
    const send = button("Send a test message");
    expect(send.disabled).toBe(true);
    expect(document.getElementById(send.getAttribute("aria-describedby")!)?.textContent).toContain(
      "review or skip web search",
    );
  });
  it("offers a cloud provider and the demo first, as one flat stepper (ST-03)", async () => {
    await render();
    const choices = [...container.querySelectorAll('[role="group"][aria-label="How to start"] button')];
    expect(choices.map((item) => item.textContent)).toEqual(["Use a cloud provider", "Try the demo"]);
    expect(button("Explore sample records")).toBeUndefined();
    await click("Try the demo");
    expect(container.textContent).toContain("Local demo for workspace-a");
    await click("Use a cloud provider");
    expect(container.textContent).not.toContain("Local demo for workspace-a");
    expect(guided.rendered).toHaveBeenLastCalledWith(expect.not.objectContaining({ showReadinessNote: true }));
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });

  it("lists the steps as a flat ordered list, not a card grid (ST-R05)", async () => {
    await render();
    const list = container.querySelector('nav[aria-label="Setup steps"] ol');
    expect(list).not.toBeNull();
    for (const step of list!.querySelectorAll("button")) expect(step.className).not.toMatch(/rounded-lg|bg-raised/);
  });
  it("Exit setup returns to Settings › Models › Get started (ST-N23)", async () => {
    await render();
    await click("Exit setup");
    expect(api.navigate).toHaveBeenCalledWith("/settings/models#onboarding");
  });
  it("names the setup page Get started, as the header link and the tab do (ST-N05)", async () => {
    await render();
    expect(container.querySelector("h1")?.textContent).toBe("Get started");
  });
});
