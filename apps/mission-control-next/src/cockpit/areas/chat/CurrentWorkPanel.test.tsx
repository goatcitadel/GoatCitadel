// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CurrentWorkPanel } from "./CurrentWorkPanel";
import type { CurrentWork } from "./chat-current-work";

async function panel(current: CurrentWork | null) {
  const host = document.createElement("div");
  const actions = { inspect: vi.fn(), review: vi.fn(), artifact: vi.fn() };
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<CurrentWorkPanel current={current} actions={actions} />);
    });
    // Details load first. A turn with citations then requests the source viewer.
    await vi.waitFor(async () => {
      await act(async () => vi.dynamicImportSettled());
      expect(host.querySelector('[aria-busy="true"]')).toBeNull();
    });
    return host.cloneNode(true) as HTMLElement;
  } finally {
    await act(async () => root.unmount());
  }
}

it("keeps full filenames and safe source links under the current objective without repeating announcements", async () => {
  const title = "notes".repeat(50) + ".md";
  const host = await panel({
    title: "Review evidence",
    steps: [],
    tools: [],
    status: { label: "Done", tone: "done" },
    turn: {
      turnId: "turn",
      trace: {},
      generatedArtifacts: [{ title, artifactId: "file" }],
      citations: [
        { title, citationId: "one", url: "https://example.com/source" },
        { title: "Local", citationId: "two", url: "file:///notes.md" },
      ],
    },
  } as unknown as CurrentWork);
  expect(host.querySelector("h3")?.textContent).toBe("Review evidence");
  expect([...host.querySelectorAll("h4")].map((element) => element.textContent?.trim())).toEqual([
    "Files",
    "Sources",
    "Activity",
  ]);
  expect(host.querySelector("button")?.textContent).toBe("Open " + title);
  expect(host.querySelectorAll("a")).toHaveLength(1);
  expect(host.querySelector("a")?.textContent).toBe(title);
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.textContent).toContain("No tool or run activity was recorded");
});

it("does not promise future work when the selected turn is unavailable", async () => {
  expect((await panel(null)).textContent).toContain("No work details are available");
});
