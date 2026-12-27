// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CitadelAccessReview } from "./CitadelAccessReview";
import { accessReviewSnapshot } from "./citadel-overview.test-support";

let root: Root, container: HTMLDivElement;
beforeEach(async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<CitadelAccessReview snapshot={accessReviewSnapshot()} onAccept={vi.fn()} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("lists only the rules that act as access rules, and the rest as records that restrict nothing", () => {
  const text = container.textContent ?? "";
  const [rules, records] = text.split("Saved records");
  expect(rules).toContain("Current access rules");
  expect(rules).toContain("No public posts: channel.* · Deny");
  for (const saved of ["Members", "alex", "Passages", "Integration grants", "calendar", "research-agent", "Retained"])
    expect(rules, `${saved} is not an access rule`).not.toContain(saved);
  expect(records).toContain("They don't restrict anything yet.");
  for (const saved of [
    "Original purpose",
    "Retained (private, sealed)",
    "research-agent",
    "two: summary",
    "alex: viewer",
    "calendar (Default account)",
  ])
    expect(records).toContain(saved);
});
