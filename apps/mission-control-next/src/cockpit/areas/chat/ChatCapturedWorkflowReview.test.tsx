// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatCapturedWorkflowReview } from "./ChatCapturedWorkflowReview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows the captured task and result, and clears them only when allowed", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onClear = vi.fn();
  const draw = (disabled: boolean) =>
    act(async () =>
      root.render(
        <ChatCapturedWorkflowReview request="Sort my files" result="Sorted 4 files" {...{ disabled, onClear }} />,
      ),
    );
  await draw(true);
  expect(host.textContent).toContain("Sort my files");
  expect(host.textContent).toContain("Sorted 4 files");
  const clear = host.querySelector("button")!;
  await act(async () => clear.click());
  expect(onClear).not.toHaveBeenCalled();
  await draw(false);
  await act(async () => clear.click());
  expect(onClear).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  host.remove();
});
