// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CurrentWorkPanel } from "./CurrentWorkPanel";
import type { CurrentWork } from "./chat-current-work";

function panel(current: CurrentWork | null) {
  const host = document.createElement("div");
  const actions = { inspect: vi.fn(), review: vi.fn(), artifact: vi.fn() };
  host.innerHTML = renderToStaticMarkup(<CurrentWorkPanel current={current} actions={actions} />);
  return host;
}

it("keeps full filenames and safe source links under the current objective without repeating announcements", () => {
  const title = "notes".repeat(50) + ".md";
  const host = panel({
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

it("does not promise future work when the selected turn is unavailable", () => {
  expect(panel(null).textContent).toContain("No work details are available");
});
