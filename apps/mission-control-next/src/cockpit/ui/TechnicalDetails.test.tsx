// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TechnicalDetails } from "./TechnicalDetails";
const { prefs, play, stop } = vi.hoisted(() => ({
  prefs: { showTechnicalDetails: false },
  play: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => prefs }));
vi.mock("./use-control-wave", () => ({ useControlWave: () => ({ play, stop }), warmControlWave: vi.fn() }));
it("defers expensive fields until the summary opens, then keeps them mounted", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const fields = vi.fn(() => <pre>diagnostic details</pre>);
  try {
    prefs.showTechnicalDetails = true;
    act(() => root.render(<TechnicalDetails>{fields}</TechnicalDetails>));
    expect(fields).not.toHaveBeenCalled();
    const details = container.querySelector("details")!;
    act(() => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const content = container.querySelector("pre");
    expect(content?.textContent).toBe("diagnostic details");
    act(() => {
      details.open = false;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(container.querySelector("pre")).toBe(content);
  } finally {
    act(() => root.unmount());
    prefs.showTechnicalDetails = false;
  }
});

it("keeps the heading in document flow when a scrolling form opts out of the wave", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    prefs.showTechnicalDetails = true;
    play.mockClear();
    act(() =>
      root.render(
        <TechnicalDetails staticHeading label="Diagnostics">
          Details
        </TechnicalDetails>,
      ),
    );
    const summary = container.querySelector("summary")!;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => summary.dispatchEvent(click));
    expect(summary.textContent).toBe("Diagnostics");
    expect(click.defaultPrevented).toBe(false);
    expect(play).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    prefs.showTechnicalDetails = false;
  }
});

function Review() {
  const [accepted, setAccepted] = useState(false);
  return (
    <>
      <p>Target /workspace/record-42 · Scope current workspace · Expires tomorrow · Deletes file</p>
      <p>Provenance current persisted record; outcome uncertain</p>
      <button type="button" onClick={() => setAccepted(true)}>
        {accepted ? "Reviewed" : "Review"}
      </button>
      <TechnicalDetails>
        <p>Revision 7 · raw event JSON</p>
      </TechnicalDetails>
    </>
  );
}
it("controls secondary payloads without resetting mounted review or removing decision evidence", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    prefs.showTechnicalDetails = false;
    act(() => root.render(<Review />));
    expect(container.textContent).not.toContain("Revision 7");
    act(() => container.querySelector("button")!.click());
    prefs.showTechnicalDetails = true;
    act(() => root.render(<Review />));
    expect(container.querySelector("details")?.open).toBe(false);
    const summary = container.querySelector("summary")!;
    expect(summary.textContent).toBe("Technical details");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => summary.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(false);
    expect(play).toHaveBeenCalledExactlyOnceWith(summary, summary, click, { preserveText: true });
    act(() => summary.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(stop).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Revision 7");
    prefs.showTechnicalDetails = false;
    act(() => root.render(<Review />));
    expect(container.textContent).toContain("Reviewed");
    expect(container.textContent).toContain("Target /workspace/record-42");
    expect(container.textContent).toContain("outcome uncertain");
  } finally {
    act(() => root.unmount());
    container.remove();
    prefs.showTechnicalDetails = false;
  }
});
