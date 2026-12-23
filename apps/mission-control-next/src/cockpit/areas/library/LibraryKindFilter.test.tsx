// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { useCockpitRoute } from "../../app/use-cockpit-route";
import {
  __resetFormDirtyRegistryForTests,
  setSectionDirty,
} from "../../../features/native-routes/library/use-form-dirty";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";
import { LibraryKindFilter, type LibraryKind } from "./LibraryKindFilter";

prepareReadyDialogFixture();

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  window.history.replaceState(null, "", "/library/files");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  __resetFormDirtyRegistryForTests();
});
/** Each kind is a page of its own, so the select is replaced on every choice. */
function Pages() {
  const { pathname } = useCockpitRoute();
  const kind = pathname.split("/").at(-1) as LibraryKind;
  return <LibraryKindFilter key={kind} value={kind} />;
}
function Link() {
  const { navigate } = useCockpitRoute();
  return (
    <button type="button" data-link onClick={() => navigate("/library/notes")}>
      Notes
    </button>
  );
}
const select = () => host.querySelector("select")!;

it("opens each kind at its own address and keeps the focus on the choice", async () => {
  await act(async () =>
    root.render(
      <CockpitNavigationProvider>
        <Pages />
      </CockpitNavigationProvider>,
    ),
  );
  expect(select().labels?.[0]?.textContent).toMatch(/^Show/);
  expect([...select().options].map((option) => option.text)).toEqual(["Files", "Artifacts", "Notes", "Scripts"]);
  // Arriving by a link leaves the focus alone.
  expect(document.activeElement).toBe(document.body);
  for (const [kind, path] of [
    ["notes", "/library/notes"],
    ["scripts", "/scripts"],
    ["files", "/library/files"],
  ]) {
    await act(async () => {
      select().value = kind!;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(window.location.pathname).toBe(path);
    expect(select().value).toBe(kind);
    expect(document.activeElement).toBe(select());
  }
});

it("forgets the focus when unsaved work holds the move", async () => {
  await act(async () =>
    root.render(
      <CockpitNavigationProvider>
        <Pages />
        <Link />
      </CockpitNavigationProvider>,
    ),
  );
  act(() => setSectionDirty("draft", true, "Upload text file"));
  await act(async () => {
    select().value = "notes";
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(window.location.pathname).toBe("/library/files");
  const cancel = [...document.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
  await act(async () => cancel.click());
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  act(() => setSectionDirty("draft", false));
  // Later, a link opens the kind that was turned down: the select does not take the focus.
  const link = host.querySelector<HTMLButtonElement>("[data-link]")!;
  link.focus();
  await act(async () => link.click());
  expect(window.location.pathname).toBe("/library/notes");
  // The closed dialog may hand its own focus back late, so say only what this select must not do.
  expect(document.activeElement).not.toBe(select());
});
