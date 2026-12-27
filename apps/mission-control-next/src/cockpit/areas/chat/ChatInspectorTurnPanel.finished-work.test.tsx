// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatFinishedWorkRecord, ChatThreadTurnRecord } from "@goatcitadel/contracts";
import { ChatInspectorTurnPanel } from "./ChatInspectorTurnPanel";

vi.mock("../../data/use-model-label", () => ({
  useModelLabel: (_providerId?: string, modelId?: string) => modelId ?? "Unknown model",
  useProviderAuthMode: () => undefined,
}));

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

const NOTE = "This compares the reply with recorded results. It doesn't prove that the work is correct.";
const toolRuns = [
  { toolRunId: "edit", toolName: "fs.write", status: "executed", args: { path: "src/price.ts" } },
  { toolRunId: "tests", toolName: "shell.exec", status: "executed", args: { command: "pnpm test" } },
  { toolRunId: "publish", toolName: "shell.exec", status: "blocked", args: { command: "pnpm publish" } },
];

function show(finishedWork: ChatFinishedWorkRecord | undefined, trace: Record<string, unknown> = {}) {
  const routing = { ...(finishedWork ? { finishedWork } : {}), ...(trace.routing as object | undefined) };
  const turn = {
    turnId: "turn-1",
    trace: { sessionId: "sess-1", model: "model-a", status: "completed", ...trace, routing },
    toolRuns,
    citations: [],
  } as unknown as ChatThreadTurnRecord;
  act(() => root.render(<ChatInspectorTurnPanel selectedTurn={turn} />));
}
const finished = (things: ChatFinishedWorkRecord["things"], comparison: "made" | "unavailable" = "made") =>
  ({ phase: "finished", comparison, things }) satisfies ChatFinishedWorkRecord;
const badge = () => container.querySelector("[data-tone]")?.textContent;
const section = () => container.querySelector('section[aria-label="What you asked for"]');
/** Each thing with its lines. */
const things = () =>
  [...(section()?.querySelectorAll("li") ?? [])].map((row) =>
    [...row.querySelectorAll("p")].map((line) => line.textContent),
  );
const link = (name: string) =>
  [...(section()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === name);

describe("What you asked for", () => {
  it("leads from each thing to the result that shows it, in the same panel", () => {
    show(
      finished([
        { text: "Fix the rounding bug.", state: "shown", toolRunIds: ["edit"] },
        {
          text: "Run the tests",
          state: "shown",
          toolRunIds: ["tests"],
          reason: "Another command ran after it and may have changed files.",
        },
        { text: "Explain the cause", state: "in_reply", toolRunIds: [] },
      ]),
    );
    expect(section()?.querySelector("h3")?.textContent).toBe("What you asked for");
    expect(things()).toEqual([
      ["Fix the rounding bug", "Shown by Write file price.ts"],
      ["Run the tests", "Shown by Run command pnpm test", "Another command ran after it and may have changed files."],
      ["Explain the cause", "Shown by the reply itself."],
    ]);
    expect(section()?.textContent).toContain(NOTE);

    act(() => link("Run command pnpm test")!.click());
    const row = document.activeElement;
    expect(row?.textContent).toBe("Run commandDone");
    expect(row).toBe(container.querySelectorAll("ol > li")[1]);
    expect(row?.getAttribute("tabindex")).toBe("-1");
  });

  it("says what isn't confirmed or wasn't done, why, and where that was seen", () => {
    show(
      finished([
        {
          text: "Add a line to the changelog",
          state: "unconfirmed",
          toolRunIds: [],
          reason: "No recorded result changes the changelog.",
          open: true,
        },
        { text: "Publish the package", state: "not_done", toolRunIds: ["publish"], reason: "This was blocked." },
        { text: "Rename the helper", state: "waiting", toolRunIds: [] },
        {
          text: "All 31 tests pass",
          state: "unconfirmed",
          toolRunIds: [],
          reason: "The reply says this, but no recorded result shows it.",
          claim: true,
        },
      ]),
    );
    expect(things()).toEqual([
      ["Add a line to the changelog", "Not confirmed. No recorded result changes the changelog."],
      ["Publish the package", "Not finished. This was blocked.", "See Run command pnpm publish"],
      ["Rename the helper", "Waits for your answer."],
      ["“All 31 tests pass”", "Not confirmed. The reply says this, but no recorded result shows it."],
    ]);
    expect(section()?.textContent).toContain("Also said in the reply");
    expect(badge()).toBe("Replied");
    show(finished([{ text: "Fix the rounding bug", state: "shown", toolRunIds: ["edit"] }]));
    expect(badge()).toBe("Done");
  });

  it("names a few of many results and says how many more there are", () => {
    show(
      finished([{ text: "Read the notes", state: "shown", toolRunIds: ["edit", "tests", "publish", "edit", "gone"] }]),
    );
    expect(things()).toEqual([
      ["Read the notes", "Shown by Write file price.ts, Run command pnpm test, Run command pnpm publish and 1 more"],
    ]);
    // A comma after a link that wraps would start the next line, so it belongs to the link but not to its name.
    const spoken = [...section()!.querySelectorAll("button")].map((button) => {
      const named = button.cloneNode(true) as HTMLElement;
      named.querySelectorAll("[aria-hidden=true]").forEach((hidden) => hidden.remove());
      return [button.textContent, named.textContent];
    });
    expect(spoken).toEqual([
      ["Write file price.ts,", "Write file price.ts"],
      ["Run command pnpm test,", "Run command pnpm test"],
      ["Run command pnpm publish", "Run command pnpm publish"],
    ]);
    show(finished([{ text: "Read the notes", state: "shown", toolRunIds: ["gone"] }]));
    expect(things()).toEqual([["Read the notes", "Shown by a recorded result."]]);
  });

  it("says when the comparison couldn't be made, with or without findings of its own", () => {
    const missing = {
      text: "Passing tests",
      state: "unconfirmed" as const,
      toolRunIds: [],
      reason: "They didn't run.",
    };
    show(finished([missing], "unavailable"));
    expect(section()?.textContent).toContain("The comparison couldn't be made. GoatCitadel's own checks are below.");
    expect(things()).toEqual([["Passing tests", "Not confirmed. They didn't run."]]);
    show(finished([], "unavailable"));
    expect(section()?.textContent).toBe("What you asked forThe comparison couldn't be made.");
  });

  it.each([
    ["a reply that wasn't compared", undefined],
    ["a reply that still goes on", { phase: "continuing", comparison: "made", things: [] }],
    ["a reply that is being compared", { phase: "checking", things: [] }],
  ] as const)("is absent on %s", (_name, record) => {
    show(record as ChatFinishedWorkRecord | undefined);
    expect(section()).toBeNull();
    expect(container.textContent).not.toContain("compar");
  });
});

describe("a reply that a restart cut off before its answer was written", () => {
  const RESTARTED = "GoatCitadel restarted during this reply.";
  const WRITTEN = "Its answer was written from the results recorded before that.";
  const routing = { turnControl: { answersFromResults: { claimedAt: "2026-12-26T10:00:00.000Z" } } };

  it("says so when its answer was written after all, and nothing for other replies", () => {
    show(undefined, { completion: { status: "complete" } });
    expect(container.textContent).not.toContain("restarted");
    show(undefined, { routing, completion: { status: "complete" } });
    expect(container.textContent).toContain(`${RESTARTED} ${WRITTEN}`);
  });

  it.each([
    ["is still being written", { status: "running" }],
    ["failed", { status: "failed", completion: { status: "interrupted" } }],
    ["was stopped", { status: "cancelled", completion: { status: "interrupted" } }],
    ["was cut off again", { status: "partial", completion: { status: "truncated" } }],
  ])("claims no finished answer when it %s", (_name, trace) => {
    show(undefined, { ...trace, routing });
    expect(container.textContent).toContain(RESTARTED);
    expect(container.textContent).not.toContain("was written");
  });
});
