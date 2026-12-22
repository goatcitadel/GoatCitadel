// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { WindowedRecordList } from "./WindowedRecordList";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const rows = [0, 1, 2].map((index) => ({ id: `row-${index}`, title: `Record ${index}` }));

it("moves arrow, Home and End focus to the caller's own control when it names one", async () => {
  await act(async () =>
    root.render(
      <WindowedRecordList items={rows} itemKey={(row) => row.id} label="Named control" focusSelector="[data-main]">
        {(row) => (
          <>
            <details>
              <summary>More</summary>
              <pre tabIndex={0}>hidden {row.title}</pre>
            </details>
            <button type="button" data-main>
              {row.title}
            </button>
          </>
        )}
      </WindowedRecordList>,
    ),
  );
  host.querySelector<HTMLElement>("[data-main]")!.focus();
  for (const [key, title] of [
    ["ArrowDown", "Record 1"],
    ["End", "Record 2"],
    ["ArrowUp", "Record 1"],
    ["Home", "Record 0"],
  ]) {
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    expect(document.activeElement?.textContent).toBe(title);
  }
});
