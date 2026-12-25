// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryLearningRecord, TraceMemoryCandidateRecord } from "@goatcitadel/contracts";
import { LessonReplacementChoice, useLessonChoice } from "./LessonReplacementChoice";

const api = vi.hoisted(() => ({ fetchTrustedMemoryLearnings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/memory", () => api);

const candidate = {
  candidateId: "c",
  workspaceId: "one",
  status: "proposed",
  reviewHash: "a".repeat(64),
  proposedInsight: "Actually, I prefer pnpm.",
  metadata: { memoryIntent: "correction" },
  promotionEligibility: { allowed: false, needsChoice: true, reason: "Which saved preference should this replace?" },
} as unknown as TraceMemoryCandidateRecord;
const npm = {
  learningId: "npm",
  workspaceId: "one",
  status: "trusted",
  insight: "Use npm.",
  sourceHash: "b".repeat(64),
} as MemoryLearningRecord;

let root: Root, container: HTMLDivElement, client: QueryClient;
const save = vi.fn();
function Harness({ shown }: { shown: TraceMemoryCandidateRecord }) {
  const choice = useLessonChoice(shown);
  return (
    <>
      {choice.needed ? <LessonReplacementChoice candidate={shown} choice={choice} /> : null}
      <button type="button" disabled={choice.blocked} onClick={() => choice.confirm() && save(choice.resolution)}>
        {choice.label("Save to memory")}
      </button>
    </>
  );
}
const render = async (shown = candidate) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Harness shown={shown} />
      </QueryClientProvider>,
    ),
  );
const button = () => [...container.querySelectorAll("button")].at(-1)!;
const radio = (label: string) =>
  [...container.querySelectorAll("label")].find((item) => item.textContent === label)?.querySelector("input");
beforeEach(() => {
  vi.resetAllMocks();
  api.fetchTrustedMemoryLearnings.mockResolvedValue({ items: [npm] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});

it("asks for a choice before saving, then names the action and the exact lesson", async () => {
  await render();
  await vi.waitFor(() => expect(radio("Use npm.")).toBeDefined());
  expect(container.querySelector("legend")?.textContent).toBe("Which saved lesson does this replace?");
  await act(async () => button().click());
  expect(save).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Choose a lesson to replace, or save this as a new one.",
  );
  await act(async () => radio("Use npm.")!.click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button().textContent).toBe("Replace lesson");
  await act(async () => button().click());
  expect(save).toHaveBeenCalledWith({ kind: "replace", learningId: "npm", expectedSourceHash: "b".repeat(64) });
  await act(async () => radio("None. Save it as a new lesson.")!.click());
  expect(button().textContent).toBe("Save new lesson");
  await act(async () => button().click());
  expect(save).toHaveBeenLastCalledWith({ kind: "new" });
});

it("needs no choice when there is no lesson it could replace", async () => {
  api.fetchTrustedMemoryLearnings.mockResolvedValue({ items: [] });
  await render();
  await vi.waitFor(() => expect(button().textContent).toBe("Save new lesson"));
  expect(container.querySelector('input[type="radio"]')).toBeNull();
  expect(container.textContent).toContain("No saved lesson can be replaced by this one");
  await act(async () => button().click());
  expect(save).toHaveBeenCalledWith({ kind: "new" });
});

it("drops a chosen lesson that changed, so it has to be chosen again", async () => {
  await render();
  await vi.waitFor(() => expect(radio("Use npm.")).toBeDefined());
  await act(async () => radio("Use npm.")!.click());
  api.fetchTrustedMemoryLearnings.mockResolvedValue({
    items: [{ ...npm, insight: "Use npm 11.", sourceHash: "c".repeat(64) }],
  });
  await act(async () => client.invalidateQueries({ queryKey: ["memory"] }));
  await vi.waitFor(() => expect(radio("Use npm 11.")).toBeDefined());
  expect(radio("Use npm 11.")!.checked).toBe(false);
  expect(button().textContent).toBe("Save to memory");
});

it("says when saved lessons can't be read, and still lets it be saved as new", async () => {
  api.fetchTrustedMemoryLearnings.mockRejectedValue(new Error("Gateway unavailable"));
  await render();
  await vi.waitFor(() => expect(container.textContent).toContain("Couldn’t read saved lessons."));
  expect(radio("None. Save it as a new lesson.")).toBeDefined();
  api.fetchTrustedMemoryLearnings.mockResolvedValue({ items: [npm] });
  await act(async () =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === "Try again")!.click(),
  );
  await vi.waitFor(() => expect(radio("Use npm.")).toBeDefined());
});

it("forgets the choice when a different version of the suggestion is shown", async () => {
  await render();
  await vi.waitFor(() => expect(radio("Use npm.")).toBeDefined());
  await act(async () => radio("Use npm.")!.click());
  await render({ ...candidate, reviewHash: "d".repeat(64) });
  expect(button().textContent).toBe("Save to memory");
});

it("asks nothing, and keeps a refused suggestion blocked, when there is no choice to make", async () => {
  await render({ ...candidate, promotionEligibility: { allowed: false, reason: "This suggestion is damaged." } });
  expect(container.querySelector("fieldset")).toBeNull();
  expect(button().disabled).toBe(true);
  expect(api.fetchTrustedMemoryLearnings).not.toHaveBeenCalled();
});

it("finds an older lesson by search when there are more than one read returns", async () => {
  const claim = {
    identity: {
      subject: "operator",
      predicate: "date_format",
      scope: { kind: "workspace", id: "one" },
      cardinality: "scalar",
    },
    value: "YYYY-MM-DD",
  };
  const newest = Array.from({ length: 500 }, (_, index) => ({ ...npm, learningId: `new-${index}`, claim }));
  api.fetchTrustedMemoryLearnings.mockImplementation(async (_workspace: string, _limit: number, query?: string) => ({
    items: !query || query === "use" ? newest : query === "npm" ? [npm] : [],
  }));
  await render();
  await vi.waitFor(() => expect(container.querySelector('input[type="search"]')).not.toBeNull());
  // An older lesson may still fit, so nothing is decided for the operator.
  expect(container.textContent).not.toContain("No saved lesson can be replaced by this one");
  expect(button().textContent).toBe("Save to memory");
  const search = async (value: string) =>
    act(async () => {
      const field = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await search("npm");
  await vi.waitFor(() => expect(radio("Use npm.")).toBeDefined());
  await act(async () => radio("Use npm.")!.click());
  expect(button().textContent).toBe("Replace lesson");
  // A lesson no longer on screen is no longer chosen.
  await search("yarn");
  await vi.waitFor(() => expect(container.textContent).toContain("No lesson you can replace matches."));
  // The choice is cleared just after the list changes.
  await vi.waitFor(() => expect(button().textContent).toBe("Save to memory"));
  // A search that is cut off too can't say that nothing matches.
  await search("use");
  await vi.waitFor(() => expect(container.textContent).toContain("Too many lessons match. Add more words."));
  expect(container.textContent).not.toContain("No lesson you can replace matches.");
});
