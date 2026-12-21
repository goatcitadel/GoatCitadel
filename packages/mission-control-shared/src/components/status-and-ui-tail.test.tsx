import React from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

import { GCSegmentedControl } from "./ui/GCSegmentedControl";

describe("segmented control", () => {
  it("handles segmented-control keyboard navigation and disabled no-op branches", () => {
    const onChange = vi.fn();
    const preventDefault = vi.fn();
    const focusOne = vi.fn();
    const focusTwo = vi.fn();
    const renderer = create(
      <GCSegmentedControl
        value="one"
        ariaLabel="Mode"
        onChange={onChange}
        options={[
          { value: "one", label: "One" },
          { value: "skip", label: "Skip", disabled: true },
          { value: "two", label: "Two" },
        ]}
      />,
      {
        createNodeMock: (element) => {
          if (element.type !== "button") {
            return {};
          }
          return element.props.children === "One" ? { focus: focusOne } : { focus: focusTwo };
        },
      },
    );

    const [one, skip, two] = renderer.root.findAllByType("button");
    act(() => one!.props.onKeyDown({ key: "ArrowRight", preventDefault }));
    expect(onChange).toHaveBeenCalledWith("two");
    expect(focusTwo).toHaveBeenCalled();

    act(() => two!.props.onKeyDown({ key: "ArrowLeft", preventDefault }));
    act(() => two!.props.onKeyDown({ key: "Home", preventDefault }));
    act(() => one!.props.onKeyDown({ key: "End", preventDefault }));
    expect(focusOne).toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalledTimes(4);

    act(() => skip!.props.onKeyDown({ key: "ArrowRight", preventDefault }));
    act(() => skip!.props.onKeyDown({ key: "x", preventDefault }));
    expect(preventDefault).toHaveBeenCalledTimes(4);
  });
});
