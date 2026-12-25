import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { ChoiceCards } from "./ChoiceCards";

const CHOICES = [
  { id: "a", title: "First", description: "The first one." },
  { id: "b", title: "Second", description: "The second one." },
] as const;

it("marks the chosen card and reports only a different choice", async () => {
  const onChoose = vi.fn();
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(<ChoiceCards label="Kinds" choices={CHOICES} selected="a" onChoose={onChoose} />);
  });
  const [first, second] = renderer.root.findAllByType("button");
  expect([first!.props["aria-pressed"], second!.props["aria-pressed"]]).toEqual([true, false]);
  expect(renderer.root.findByProps({ role: "group" }).props["aria-label"]).toBe("Kinds");
  await act(async () => first!.props.onClick());
  expect(onChoose).not.toHaveBeenCalled();
  await act(async () => second!.props.onClick());
  expect(onChoose).toHaveBeenCalledExactlyOnceWith("b");
  await act(async () => renderer.unmount());
});
