// @vitest-environment happy-dom
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiPreferencesProvider } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { AppearanceSettings } from "./AppearanceSettings";

vi.mock("../../../features/native-routes/settings/use-desktop-notifications", () => ({
  describeDesktopPermission: () => "System notifications are not allowed yet.",
  useDesktopNotifications: () => ({
    desktopPermission: "default",
    checkingPermission: false,
    checkDesktopPermission: vi.fn(),
    sendTestNotification: vi.fn(),
    notificationFeedback: null,
  }),
}));
vi.mock("./DesktopUpdateSettings", () => ({ DesktopUpdateSettings: () => null }));
const routing = vi.hoisted(() => ({ workspaces: [] as string[] }));
vi.mock("./AttentionNotificationRouting", () => ({
  AttentionNotificationRouting: ({ workspaceId }: { workspaceId: string }) => {
    routing.workspaces.push(workspaceId);
    return <section aria-label="Notification routing" />;
  },
}));

let view: ReactTestRenderer;
const text = (node: ReactTestInstance | string): string =>
  typeof node === "string" ? node : node.children.map(text).join("");
const select = (label: string) =>
  view.root
    .findAll((node) => node.type === "select" && node.props.id !== undefined)
    .find((node) => {
      const labelNode = view.root.findAll(
        (candidate) => candidate.type === "label" && candidate.props.htmlFor === node.props.id,
      );
      return labelNode.some((candidate) => text(candidate).includes(label));
    })!;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  window.localStorage.setItem("goatcitadel.ui.workspace_id.v1", "workspace-7");
  routing.workspaces.length = 0;
});
afterEach(async () => {
  if (view) await act(async () => view.unmount());
  vi.useRealTimers();
});

async function mount() {
  await act(async () => {
    view = create(
      <UiPreferencesProvider>
        <AppearanceSettings />
      </UiPreferencesProvider>,
    );
  });
}

describe("General › Appearance and attention", () => {
  it("GL-15 / ST-25: offers Light, Dark and Match system, defaulting to Match system", async () => {
    await mount();
    const theme = select("Color theme");
    expect(theme.props.value).toBe("system");
    expect(theme.findAllByType("option").map((option) => [option.props.value, text(option)])).toEqual([
      ["light", "Light"],
      ["dark", "Dark"],
      ["system", "Match system"],
    ]);
    expect(text(view.root)).not.toContain("Bright sky");
    expect(text(view.root)).not.toContain("Lifted navy");
    await act(async () => theme.props.onChange({ target: { value: "dark" } }));
    expect(window.localStorage.getItem("goatcitadel.ui.theme.v1")).toBe("dark");
    expect(select("Color theme").props.value).toBe("dark");
  });

  it("ST-16: says changes save automatically and briefly confirms the last change without a new live region", async () => {
    await mount();
    const note = view.root.findByProps({ "data-settings-save-model": "automatic" });
    expect(text(note)).toContain("tries to save each change automatically");
    expect(note.props.role).toBeUndefined();
    const liveRegions = () =>
      view.root.findAll((node) => node.props.role === "status" || node.props.role === "alert").length;
    const before = liveRegions();
    await act(async () => select("Density").props.onChange({ target: { value: "compact" } }));
    expect(text(note)).toContain("Density saved.");
    expect(liveRegions()).toBe(before);
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(text(view.root.findByProps({ "data-settings-save-model": "automatic" }))).not.toContain("Density saved.");
  });

  it("ST-16: never claims a change was saved when the browser refuses to store settings", async () => {
    await mount();
    const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    try {
      await act(async () => select("Density").props.onChange({ target: { value: "compact" } }));
      const note = text(view.root.findByProps({ "data-settings-save-model": "automatic" }));
      expect(note).toContain("Couldn't save density in this browser.");
      expect(note).not.toContain("Density saved.");
    } finally {
      setItem.mockRestore();
    }
  });

  const densityKey = "goatcitadel.ui.density.v1";
  const modeKey = "goatcitadel.ui.mode.v1";
  const detailsKey = "goatcitadel.ui.technical_details.v1";
  const saveNote = () => text(view.root.findByProps({ "data-settings-save-model": "automatic" }));

  function rejectWrites(reject: (key: string) => boolean) {
    const setItem = window.localStorage.setItem.bind(window.localStorage);
    return vi.spyOn(window.localStorage, "setItem").mockImplementation((key, value) => {
      if (reject(key)) throw new DOMException("Quota exceeded", "QuotaExceededError");
      setItem(key, value);
    });
  }

  it("confirms a density overwrite when storage has no room for a new key", async () => {
    window.localStorage.setItem(densityKey, "comfortable");
    await mount();
    const writes = rejectWrites((key) => window.localStorage.getItem(key) === null);
    try {
      await act(async () => select("Density").props.onChange({ target: { value: "compact" } }));
      expect(window.localStorage.getItem(densityKey)).toBe("compact");
      expect(saveNote()).toContain("Density saved.");
    } finally {
      writes.mockRestore();
    }
  });

  it("reports a refused density write even when other keys can be written", async () => {
    window.localStorage.setItem(densityKey, "comfortable");
    await mount();
    const writes = rejectWrites((key) => key === densityKey);
    try {
      await act(async () => select("Density").props.onChange({ target: { value: "compact" } }));
      expect(select("Density").props.value).toBe("compact");
      expect(window.localStorage.getItem(densityKey)).toBe("comfortable");
      expect(saveNote()).toContain("Couldn't save density in this browser.");
    } finally {
      writes.mockRestore();
    }
  });

  it.each([
    [modeKey, detailsKey, "true"],
    [detailsKey, modeKey, "advanced"],
  ])("reports an incomplete presentation save when %s fails", async (rejectedKey, savedKey, savedValue) => {
    await mount();
    const writes = rejectWrites((key) => key === rejectedKey);
    try {
      await act(async () => select("Settings presentation").props.onChange({ target: { value: "advanced" } }));
      expect(select("Settings presentation").props.value).toBe("advanced");
      expect(window.localStorage.getItem(rejectedKey)).toBeNull();
      expect(window.localStorage.getItem(savedKey)).toBe(savedValue);
      expect(saveNote()).toContain("Couldn't save all settings presentation changes in this browser.");
    } finally {
      writes.mockRestore();
    }
  });

  it("offers finished-reply notifications, off by default and only with system notifications on", async () => {
    await mount();
    const checkbox = (label: string) =>
      view.root
        .findAllByType("label")
        .find((node) => text(node).includes(label))!
        .findByType("input");
    const reply = () => checkbox("Notify me when a reply finishes");
    const help = () => text(view.root.findByProps({ id: reply().props["aria-describedby"] }));
    expect(reply().props.checked).toBe(false);
    expect(reply().props.disabled).toBe(true);
    expect(help()).toBe("Turn on system notifications above to use this.");
    await act(async () =>
      checkbox("Use system notifications when allowed").props.onChange({ target: { checked: true } }),
    );
    expect(reply().props.disabled).toBe(false);
    expect(help()).toBe("Only when Mission Control isn't in front. Off until you turn it on.");
    await act(async () => reply().props.onChange({ target: { checked: true } }));
    expect(reply().props.checked).toBe(true);
    expect(window.localStorage.getItem("goatcitadel.notifications.reply_finished.v1")).toBe("true");
    expect(saveNote()).toContain("Finished-reply notifications saved.");
  });

  it("ST-09: renders notification routing beside Attention for the active workspace", async () => {
    await mount();
    expect(view.root.findAllByProps({ "aria-label": "Notification routing" })).toHaveLength(1);
    expect(routing.workspaces.at(-1)).toBe("workspace-7");
  });

  it("ST-R02: scopes Saved automatically to the preference fields, not to routing or updates", async () => {
    await mount();
    const preferences = view.root.findByProps({ "aria-label": "Appearance and attention" });
    expect(preferences.findAllByProps({ "data-settings-save-model": "automatic" })).toHaveLength(1);
    expect(preferences.findAllByProps({ "aria-label": "Notification routing" })).toHaveLength(0);
    expect(String(preferences.props.className)).not.toContain("border-t");
    // The line speaks for these preferences only; routing and updates save through their own reviews.
    const note = text(preferences.findByProps({ "data-settings-save-model": "automatic" }));
    expect(note).toContain("These preferences apply right away");
    expect(note).not.toContain("on this page");
  });

  it("ST-11 / ST-27: General selects use the shared 44px control class", async () => {
    await mount();
    const selects = view.root.findAllByType("select");
    expect(selects.length).toBeGreaterThan(0);
    for (const select of selects) expect(String(select.props.className)).toContain("min-h-11");
  });
});
