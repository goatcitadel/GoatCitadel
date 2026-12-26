// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CitadelAccessSnapshot } from "@goatcitadel/contracts";
import { accessReviewSnapshot } from "../../../features/native-routes/library/citadel-overview.test-support";
import { CitadelAccessReview } from "./CitadelAccessReview";

vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ showTechnicalDetails: false }),
}));

let root: Root, container: HTMLDivElement;
const accept = vi.fn();
async function render(snapshot: CitadelAccessSnapshot | null) {
  await act(async () => root.render(<CitadelAccessReview snapshot={snapshot} onAccept={accept} />));
}
/** The records behind the disclosure, and everything the reader sees without opening it. */
function split() {
  const records = [...container.querySelectorAll("details")].find((node) =>
    node.querySelector("summary")?.textContent?.startsWith("Saved records"),
  );
  expect(records, "a disclosure named Saved records").toBeDefined();
  const rest = container.cloneNode(true) as HTMLElement;
  for (const node of rest.querySelectorAll("details")) node.remove();
  return { records: records!.textContent ?? "", rules: rest.textContent ?? "" };
}

beforeEach(() => {
  accept.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the Citadel access review", () => {
  it("shows the rules that act, and nothing else, as access rules", async () => {
    await render(accessReviewSnapshot());
    const { rules } = split();
    expect(rules).toContain("Current access rules");
    expect(rules).toContain("No public posts: channel.* · Deny");
    for (const saved of ["Members", "Passages", "Integration grants", "research-agent", "Retained", "Original purpose"])
      expect(rules, `${saved} is not an access rule`).not.toContain(saved);
    expect(rules).not.toMatch(/policy/iu);
  });

  it("keeps the other saved records in reach and says they restrict nothing", async () => {
    await render(accessReviewSnapshot());
    const { records } = split();
    expect(records).toContain("They don't restrict anything yet.");
    for (const saved of [
      "Original purpose (risk setting: Balanced; model policy: Local first, guarded cloud)",
      "Retained (Private, sealed)",
      "research-agent",
      "Retained → another Citadel: summary",
      "alex: viewer",
      "calendar (Default account): read · read",
    ])
      expect(records).toContain(saved);
    expect(records).not.toContain("No public posts");
  });

  it("does not claim that a rule changed when it may have been a saved record", async () => {
    await render(accessReviewSnapshot());
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "This Citadel's rules or saved records changed since your review. Check them below before retrying.",
    );
  });

  it("says plainly when there are no rules", async () => {
    await render({ ...accessReviewSnapshot(), wards: [] });
    expect(split().rules).toContain("Rules · Wards · 0None");
  });

  it("accepts the review from its button", async () => {
    await render(accessReviewSnapshot());
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Use current access review",
    )!;
    await act(async () => button.click());
    expect(accept).toHaveBeenCalledOnce();
  });
});
