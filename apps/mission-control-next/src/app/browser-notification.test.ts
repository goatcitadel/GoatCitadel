import { afterEach, expect, it, vi } from "vitest";
import { showBrowserNotification } from "./browser-notification";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("requests a silent desktop notice so only the app's selected sound plays", () => {
  const notify = Object.assign(
    vi.fn(function Notification() {}),
    { permission: "granted" },
  );
  vi.stubGlobal("window", { Notification: notify });

  showBrowserNotification("Approval waiting", "warning", { tag: "approval", onClick: vi.fn() });
  expect(notify).toHaveBeenCalledExactlyOnceWith("GoatCitadel", {
    body: "Approval waiting",
    tag: "approval",
    silent: true,
  });
});
