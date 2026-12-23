// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { revealSetting } from "./use-settings-search";

afterEach(() => document.body.replaceChildren());

it("opens the closed group that holds a setting before scrolling to it", async () => {
  document.body.innerHTML = '<details><summary>More features</summary><div id="feature-switch-x"></div></details>';
  const row = document.getElementById("feature-switch-x")!;
  const openWhenScrolled: boolean[] = [];
  row.scrollIntoView = () => void openWhenScrolled.push(document.querySelector("details")!.open);
  revealSetting("feature-switch-x");
  await vi.waitFor(() => expect(openWhenScrolled).toEqual([true]));
});
