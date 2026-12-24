// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { LibraryKnowledgeFold } from "./LibraryKnowledgeFold";

it("opens again when a link leads to something else in it, and otherwise stays as the operator left it", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (linked: string | null) =>
    act(async () =>
      root.render(
        <LibraryKnowledgeFold title="External sources" description="Work from elsewhere." linked={linked}>
          <p>Content</p>
        </LibraryKnowledgeFold>,
      ),
    );
  const fold = () => container.querySelector("details")!;
  const close = () =>
    act(async () => {
      fold().open = false;
      fold().dispatchEvent(new Event("toggle"));
    });
  await show("b");
  expect(fold().open).toBe(true);
  await close();
  await show("b");
  expect(fold().open).toBe(false);
  await show("a");
  expect(fold().open).toBe(true);
  await act(async () => root.unmount());
  container.remove();
});
