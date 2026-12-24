import { act, create } from "react-test-renderer";
import { Plus } from "lucide-react";
import { expect, it } from "vitest";
import { HeaderAction, HeaderCompactContext } from "./HeaderAction";

it("keeps a short word beside the icon on a phone when the page asks for one", async () => {
  let renderer!: ReturnType<typeof create>;
  const show = (phone: boolean) => (
    <HeaderCompactContext.Provider value={phone}>
      <HeaderAction icon={Plus} wideIcon label="Add knowledge" phoneLabel="Add" />
    </HeaderCompactContext.Provider>
  );
  const button = () => renderer.root.findByType("button");
  const words = () =>
    button()
      .children.filter((child) => typeof child === "string")
      .join("")
      .trim();
  await act(async () => {
    renderer = create(show(false));
  });
  expect(words()).toBe("Add knowledge");
  await act(async () => renderer.update(show(true)));
  expect(words()).toBe("Add");
  expect(button().props["aria-label"]).toBe("Add knowledge");
  await act(async () => renderer.unmount());
});
