// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { __resetSettingsChangesForTests } from "../../../features/native-routes/settings/use-settings-change";
import {
  awaitingLlamaApproval,
  llamaPlanFixture,
} from "../../../features/native-routes/settings/llama-setup.test-support";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { FEATURE_SWITCH_FLAGS } from "./feature-switches";
import { MORE_FEATURES } from "./feature-switch-groups";
import { __resetLeftFlipsForTests } from "./left-flips";
import { __resetSettingsApprovalDialogsForTests } from "./SettingsApprovalDialog";
import { SettingsArea } from "./SettingsArea";

const api = vi.hoisted(() => ({
  fetchSettings: vi.fn(),
  patchSettings: vi.fn(),
  fetchChangePlan: vi.fn(),
  fetchChangePlans: vi.fn(),
}));
// The approval stays open for the whole test, so its dialog never has anything to show.
vi.mock("@goatcitadel/mission-control-shared/api/approvals", () => ({
  fetchApproval: () => new Promise(() => undefined),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@goatcitadel/mission-control-shared/api/client")>()),
  ...api,
  fetchOnboardingState: () => new Promise(() => undefined),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeCitadelId: "citadel-a", activeWorkspaceId: "workspace-a" }),
}));
vi.mock("./VoiceRuntimeSettings", () => ({ VoiceRuntimeSettings: () => <p>Voice owner</p> }));
vi.mock("./SpokenReplyVoiceSettings", () => ({ SpokenReplyVoiceSettings: () => null }));

const FEATURE = MORE_FEATURES[0]!;
const settings = {
  revision: 4,
  features: Object.fromEntries(FEATURE_SWITCH_FLAGS.map((flag) => [flag, false])),
};
const plan = {
  ...awaitingLlamaApproval(llamaPlanFixture()),
  origin: { workspaceId: "default", surface: "settings" as const },
  request: {
    kind: "runtime_configuration" as const,
    change: { operation: "feature_flag" as const, flag: FEATURE.flag, enabled: true },
  },
  target: { ownerId: "runtime_settings", resourceId: `feature:${FEATURE.flag}`, expectedRevision: 4 },
};

let unmount: () => void;
let container: HTMLElement;
const settle = async () => {
  for (let tick = 0; tick < 8; tick += 1)
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
};
async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <SettingsArea />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
  unmount = () => {
    act(() => root.unmount());
    client.clear();
    container.remove();
  };
  await settle();
}
const row = () => container.querySelector<HTMLElement>(`#${FEATURE.anchor}`)!;
const toggle = () => row().querySelector<HTMLButtonElement>('[role="switch"]')!;
const group = () => row().closest("details")!;
const groupLine = () => group().querySelector("summary")!.textContent;
async function flip() {
  await act(async () => {
    group().open = true;
    toggle().click();
  });
  await settle();
}
async function openTab(label: string) {
  await act(async () => {
    const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (item) => item.textContent === label,
    )!;
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
}
function expectWaiting() {
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(toggle().getAttribute("aria-disabled")).toBe("true");
  expect(row().textContent).toContain("Waiting for your approval");
}

beforeEach(() => {
  window.history.replaceState(null, "", "/settings/advanced?shell=cockpit#feature-switches");
  api.fetchSettings.mockResolvedValue(settings);
  api.patchSettings.mockResolvedValue({ ...settings, changePlanReceipt: plan });
  api.fetchChangePlan.mockResolvedValue(plan);
  api.fetchChangePlans.mockResolvedValue({ items: [] });
});
afterEach(() => {
  unmount();
  __resetSettingsChangesForTests();
  __resetLeftFlipsForTests();
  __resetSessionDraftsForTests();
  __resetSettingsApprovalDialogsForTests();
  window.history.replaceState(null, "", "/");
  vi.resetAllMocks();
});

describe("a waiting switch in the closed group", () => {
  it("is counted on the group's line, also after the group is closed", async () => {
    await mount();
    expect(groupLine()).not.toContain("waiting");
    await flip();
    expectWaiting();
    expect(groupLine()).toContain("1 waiting");
    await act(async () => void (group().open = false));
    await settle();
    expect(groupLine()).toContain("1 waiting");
    expectWaiting();
  });

  it("survives a change of tab", async () => {
    await mount();
    await flip();
    await openTab("Voice");
    expect(window.location.hash).toBe("#voice-runtime");
    expect(row().closest("[hidden]")).not.toBeNull();
    await openTab("Features");
    expect(row().closest("[hidden]")).toBeNull();
    expectWaiting();
    expect(api.patchSettings).toHaveBeenCalledTimes(1);
  });

  it("is still counted when the page is opened again", async () => {
    await mount();
    await flip();
    unmount();
    await mount();
    expect(group().open).toBe(false);
    expect(groupLine()).toContain("1 waiting");
    expectWaiting();
  });

  it("is counted while its outcome is unconfirmed", async () => {
    api.patchSettings.mockRejectedValue(new Error("Failed to fetch"));
    await mount();
    await flip();
    expect(row().textContent).toContain("isn't confirmed yet");
    expect(groupLine()).toContain("1 waiting");
  });
});
