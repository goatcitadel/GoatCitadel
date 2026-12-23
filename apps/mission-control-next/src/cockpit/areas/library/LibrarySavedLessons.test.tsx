// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryLearningRecord } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { LibrarySavedLessons } from "./LibrarySavedLessons";

const api = vi.hoisted(() => ({ rewordMemoryLearning: vi.fn(), forgetMemoryLearning: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/memory", () => api);

const lesson = (learningId: string, insight: string) =>
  ({
    learningId,
    workspaceId: "one",
    key: learningId,
    type: "operator_preference",
    status: "trusted",
    insight,
    sourceHash: "b".repeat(64),
  }) as MemoryLearningRecord;
const npm = lesson("npm", "Use npm.");
const spanish = lesson("spanish", "I prefer Spanish replies.");
const conflict = new ApiRequestError("conflict", {
  kind: "http",
  method: "POST",
  path: "/api/v1/memory/learnings/npm/forget",
  status: 409,
  body: { error: "This lesson changed. Refresh to see its current words." },
});

let root: Root, container: HTMLDivElement, client: QueryClient;
const render = async (lessons: MemoryLearningRecord[]) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibrarySavedLessons workspaceId="one" lessons={lessons} reading={false} />
      </QueryClientProvider>,
    ),
  );
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  );
const press = async (name: string) => act(async () => button(name)!.click());
const type = async (value: string) =>
  act(async () => {
    const field = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
beforeEach(() => {
  vi.resetAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient();
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});

it("rewords a lesson in its row and says so", async () => {
  api.rewordMemoryLearning.mockResolvedValue({ previous: npm, next: { ...npm, insight: "Use pnpm." } });
  const refreshed = vi.spyOn(client, "invalidateQueries");
  await render([npm, spanish]);
  await press("Edit: Use npm.");
  const field = container.querySelector("textarea")!;
  expect(container.querySelector(`label[for="${field.id}"]`)?.textContent).toBe("Edit lesson");
  expect(field.value).toBe("Use npm.");
  expect(document.activeElement).toBe(field);
  expect(button("Save change")!.disabled).toBe(true);
  await type("  ");
  expect(button("Save change")!.disabled).toBe(true);
  await type(" Use pnpm. ");
  await press("Save change");
  expect(api.rewordMemoryLearning).toHaveBeenCalledWith(npm, "Use pnpm.");
  expect(container.querySelector("textarea")).toBeNull();
  // Focus moves to the outcome, so a screen reader reads it once: it is not a live region too.
  expect(document.activeElement?.textContent).toBe("Lesson changed.");
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(refreshed).toHaveBeenCalledWith({ queryKey: ["library", "memory", "one"] });
  expect(refreshed).toHaveBeenCalledWith({ queryKey: ["memory"] });
  expect(refreshed).toHaveBeenCalledWith({ queryKey: ["library", "memory-proposals", "one"] });
});

it("leaves the lesson alone on Cancel and returns to its Edit button", async () => {
  await render([npm]);
  await press("Edit: Use npm.");
  await type("Something else");
  await press("Cancel");
  expect(container.textContent).toContain("Use npm.");
  expect(document.activeElement).toBe(button("Edit: Use npm."));
  expect(api.rewordMemoryLearning).not.toHaveBeenCalled();
});

it("states what forgetting does before it forgets, and keeps the result when no lesson is left", async () => {
  api.forgetMemoryLearning.mockResolvedValue({ ...npm, status: "forgotten" });
  await render([npm]);
  await press("Forget: Use npm.");
  expect(container.textContent).toContain(
    "Forget this lesson? Chats in this workspace stop using it. You can't undo this here.",
  );
  expect(api.forgetMemoryLearning).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button("Keep it"));
  await press("Keep it");
  expect(document.activeElement).toBe(button("Forget: Use npm."));
  await press("Forget: Use npm.");
  await press("Forget lesson");
  expect(api.forgetMemoryLearning).toHaveBeenCalledWith(npm);
  await render([]);
  expect(document.activeElement?.textContent).toBe("Lesson forgotten.");
  expect(container.querySelector("li")).toBeNull();
});

it("keeps the words typed and the reason when the lesson changed elsewhere", async () => {
  api.rewordMemoryLearning.mockRejectedValue(conflict);
  await render([npm, spanish]);
  await press("Edit: Use npm.");
  await type("Use pnpm.");
  await press("Save change");
  await render([spanish]);
  expect(container.querySelector("textarea")!.value).toBe("Use pnpm.");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("your change wasn’t saved");
  await press("Cancel");
  expect(container.textContent).not.toContain("Use npm.");
  // Its own Edit button is gone, so focus stays with the lessons.
  expect(document.activeElement).toBe(container.querySelector("ul"));
});

it("sends one request for a double press and opens one row at a time", async () => {
  api.forgetMemoryLearning.mockReturnValue(new Promise(() => undefined));
  await render([npm, spanish]);
  await press("Edit: Use npm.");
  await press("Forget: I prefer Spanish replies.");
  expect(container.querySelector("textarea")).toBeNull();
  await act(async () => {
    button("Forget lesson")!.click();
    button("Forget lesson")!.click();
  });
  expect(api.forgetMemoryLearning).toHaveBeenCalledTimes(1);
  expect(button("Keep it")!.disabled).toBe(true);
  expect(button("Edit: Use npm.")!.disabled).toBe(true);
});

it("does not let another row take over words that aren't saved yet", async () => {
  await render([npm, spanish]);
  await press("Edit: Use npm.");
  expect(button("Edit: I prefer Spanish replies.")!.disabled).toBe(false);
  await type("Use pnpm.");
  expect(button("Edit: I prefer Spanish replies.")!.disabled).toBe(true);
  expect(button("Forget: I prefer Spanish replies.")!.disabled).toBe(true);
  await press("Cancel");
  expect(button("Edit: I prefer Spanish replies.")!.disabled).toBe(false);
});

it("shows nothing when there are no saved lessons", async () => {
  await render([]);
  expect(container.textContent).toBe("");
});

it("moves focus to the page heading when the only lesson is gone after a failed save", async () => {
  const heading = document.body.insertBefore(document.createElement("h1"), container);
  heading.textContent = "Memory";
  api.rewordMemoryLearning.mockRejectedValue(conflict);
  await render([npm]);
  await press("Edit: Use npm.");
  await type("Use pnpm.");
  await press("Save change");
  await render([]);
  expect(container.querySelector("textarea")!.value).toBe("Use pnpm.");
  await press("Cancel");
  expect(container.textContent).toBe("");
  expect(document.activeElement).toBe(heading);
  heading.remove();
});
