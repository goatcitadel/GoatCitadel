// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ChatFinishedWorkThingRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { ChatFinishedWorkLine } from "./ChatFinishedWorkLine";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const thing = (text: string, over: Partial<ChatFinishedWorkThingRecord> = {}): ChatFinishedWorkThingRecord => ({
  text,
  state: "unconfirmed",
  toolRunIds: [],
  ...over,
});
function line(things: ChatFinishedWorkThingRecord[], status = "completed", failure?: object) {
  const trace = { status, failure, routing: { finishedWork: { phase: "finished", comparison: "made", things } } };
  act(() => root.render(<ChatFinishedWorkLine turn={{ turnId: "t1", trace } as unknown as ChatThreadTurnRecord} />));
  return container.textContent;
}

it("names what you asked for first, then what the reply only says", () => {
  expect(line([thing("All tests pass.", { claim: true }), thing("Update the docs.")])).toBe(
    "Not confirmed: Update the docs; “All tests pass”",
  );
});

it("stays one compact line: the rest is in Chat details", () => {
  expect(line(["One", "Two", "Three", "Four", "Five"].map((text) => thing(text)))).toBe(
    "Not confirmed: One; Two; Three, and 2 more",
  );
});

it("tells what isn't finished from what only lacks a result, in the warning tone", () => {
  const things = [thing("Update the docs"), thing("Publish the package", { state: "not_done" })];
  expect(line(things)).toBe("Not finished: Publish the package. Not confirmed: Update the docs");
  expect(container.querySelector("svg.text-status-waiting.lucide-triangle-alert")).not.toBeNull();
  // The card of a reply that ended early only gives the reason for that.
  const limit = { replyStop: "user_limit", message: "This reply reached the limit you set." };
  expect(line(things, "partial", limit)).toBe("Not finished: Publish the package. Not confirmed: Update the docs");
});

it("warns of nothing when the reply only asks you something first", () => {
  const waiting = thing("Publish the package", { state: "waiting" });
  expect(line([thing("Fix the bug", { state: "shown" }), waiting])).toBe("Waits for your answer: Publish the package");
  expect(container.querySelector(".lucide-triangle-alert")).toBeNull();
  expect(line([thing("Update the docs"), waiting])).toBe(
    "Not confirmed: Update the docs. Waits for your answer: Publish the package",
  );
  expect(container.querySelector(".lucide-triangle-alert")).not.toBeNull();
});
