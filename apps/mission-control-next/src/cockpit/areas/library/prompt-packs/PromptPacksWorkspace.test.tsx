// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../../features/native-routes/library/session-drafts";
import { CockpitNavigationProvider } from "../../../app/CockpitNavigationProvider";
import { AreaTabsProvider } from "../../../ui/AreaHeader";
import { LibraryPromptPacks } from "../LibraryPromptPacks";
import { api, assessments, OTHER_PACK, PACK, report, resetApi, tests } from "./prompt-packs-fixture";

const refresh = vi.hoisted(() => ({ fallback: undefined as undefined | ((on: boolean) => void) }));
vi.mock("@goatcitadel/mission-control-shared/api/client", async () => (await import("./prompt-packs-fixture")).api);
vi.mock(
  "@goatcitadel/mission-control-shared/api/model-comparisons",
  async () => (await import("./prompt-packs-fixture")).comparisons,
);
vi.mock("@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog", async () => {
  const { catalog } = await import("./prompt-packs-fixture");
  return { useProviderModelCatalog: () => catalog };
});
vi.mock("@goatcitadel/mission-control-shared/hooks/useRefreshSubscription", () => ({
  useRefreshSubscription: (
    _topic: string,
    _run: unknown,
    options: { onFallbackStateChange: (on: boolean) => void },
  ) => {
    refresh.fallback = options.onFallbackStateChange;
  },
}));

const LIST = "/library/prompt-packs?shell=cockpit";
const ONE = `${LIST}&view=pack%3Apack-1`;
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  resetApi();
  window.sessionStorage.clear();
  __resetSessionDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";
// The first page of a run also loads its code.
const sees = (words: string) => vi.waitFor(() => expect(text()).toContain(words), { timeout: 5_000 });
const heading = () => container.querySelector("h1")?.textContent;
const named = (selector: string, name: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === name,
  );
const button = (name: string) => {
  const found = named("button", name);
  if (!found) throw new Error(`No button "${name}"`);
  return found as HTMLButtonElement;
};
async function press(name: string) {
  await act(async () => button(name).click());
}
async function openOther() {
  await act(async () => {
    window.history.pushState(null, "", `${LIST}&view=pack%3A${OTHER_PACK.packId}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await sees("Say it plainly");
}
async function follow(words: string) {
  const link = [...container.querySelectorAll("a")].find((item) => item.textContent?.includes(words));
  if (!link) throw new Error(`No link "${words}"`);
  await act(async () => link.click());
}
async function type(label: string, value: string) {
  const caption = [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
  const field = document.getElementById(caption?.htmlFor ?? "") as HTMLInputElement | null;
  if (!field) throw new Error(`No field "${label}"`);
  await act(async () => {
    const owner = Object.getPrototypeOf(field) as object;
    Object.getOwnPropertyDescriptor(owner, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
async function tab(name: string) {
  const item = named('[role="tab"]', name);
  if (!item) throw new Error(`No tab "${name}"`);
  await act(async () => item.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
}
async function more(name: string) {
  await act(async () => {
    button("More").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await vi.waitFor(() => expect(named('[role="menuitem"]', name)).toBeDefined());
  await act(async () => named('[role="menuitem"]', name)!.click());
}
async function open(path: string) {
  await act(async () => {
    window.history.replaceState(null, "", path);
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CockpitNavigationProvider>
          <AreaTabsProvider label="Library sections" tabs={[]} current="agents" navigate={() => undefined}>
            <LibraryPromptPacks workspaceId="workspace-a" />
          </AreaTabsProvider>
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    );
  });
}
async function openPack() {
  await open(ONE);
  await sees("Trace a local failure");
}

describe("the pack list", () => {
  it("lists the packs, and opens one at its own address", async () => {
    await open(LIST);
    await sees("Operator trust pack");
    expect(text()).toContain("7 prompts");
    expect(text()).not.toContain("Trace a local failure");
    await follow("Operator trust pack");
    await sees("Trace a local failure");
    expect(heading()).toBe("Operator trust pack");
    expect(new URLSearchParams(window.location.search).get("view")).toBe("pack:pack-1");
  });

  it("says so when there are no packs, and offers to try again when they cannot be read", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [] });
    await open(LIST);
    await sees("No prompt packs yet");
    act(() => root.unmount());
    root = createRoot(container);
    api.fetchPromptPacks.mockRejectedValue(new Error("offline"));
    await open(LIST);
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(text()).not.toContain("No prompt packs yet");
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK] });
    await press("Try again");
    await sees("Operator trust pack");
  });

  it("imports pasted text and opens the new pack", async () => {
    await open(LIST);
    await sees("Operator trust pack");
    await press("Import a pack");
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
    await press("Close");
    expect(document.activeElement).toBe(button("Import a pack"));
    await press("Import a pack");
    await type("Paste the pack", "# Other");
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    await press("Import pack");
    expect(api.importPromptPack).toHaveBeenCalledWith({ content: "# Other", sourceLabel: "manual-import" });
    await vi.waitFor(() => expect(heading()).toBe("Writing quality"));
    expect(text()).toMatch(/Imported \d+ prompt/u);
  });

  it("opens the imported pack even when the list cannot be read again", async () => {
    await open(LIST);
    await sees(PACK.name);
    api.fetchPromptPacks.mockRejectedValue(new Error("Gateway is busy"));
    await press("Import a pack");
    await type("Paste the pack", "# Other");
    await press("Import pack");
    await vi.waitFor(() => expect(heading()).toBe(OTHER_PACK.name));
    await sees("Say it plainly");
  });

  it("marks the page busy until the packs are read", async () => {
    api.fetchPromptPacks.mockReturnValue(new Promise(() => undefined));
    await open(LIST);
    expect(container.querySelector('[aria-busy="true"]')?.textContent).toContain("Loading prompt packs");
  });

  it("explains a link to a pack that is gone when no packs are left", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [] });
    await open(ONE);
    await sees("This prompt pack is not here");
    expect(text()).toContain("See all packs");
  });

  it("waits for a pack's own results after an empty pack", async () => {
    const empty = { runs: [], latestAssessments: [], summary: { ...report.summary, totalTests: 0 } };
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, { ...OTHER_PACK, testCount: 0 }] });
    api.fetchPromptPackTests.mockResolvedValue({ items: [] });
    api.fetchPromptPackReport.mockResolvedValue(empty);
    await open(`${LIST}&view=pack%3A${OTHER_PACK.packId}`);
    await sees("Compare models");
    let arrive: (value: unknown) => void = () => undefined;
    api.fetchPromptPackTests.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    api.fetchPromptPackReport.mockResolvedValue(report);
    await follow("Back to all packs");
    await follow("Operator trust pack");
    expect(text()).toContain("Loading prompt packs");
    await act(async () => arrive({ items: tests }));
    expect(container.querySelector("textarea")?.value).toBe("TEST-03, TEST-06");
  });
});

describe("a pack", () => {
  it("sums up its results in a sentence, with every prompt's own state in words", async () => {
    await openPack();
    expect(text()).toContain("1 of 7 passed");
    expect(text()).toContain("1 needs your review, 1 needs a score");
    for (const words of ["Passed · 92 out of 100", "Did not pass · 41 out of 100", "Needs your review · 68 out of 100"])
      expect(text()).toContain(words);
    for (const words of ["Needs a score", "Did not finish", "Waiting for you", "Not run yet"])
      expect(text()).toContain(words);
  });

  it("says a pack that never ran is not run yet, with no score", async () => {
    api.fetchPromptPackReport.mockResolvedValue({
      ...report,
      runs: [],
      latestAssessments: [],
      summary: { ...report.summary, autoScoredRuns: 0 },
    });
    await openPack();
    expect(named("h2", "Not run yet")).toBeDefined();
    expect(text()).not.toMatch(/\d+ of 7 passed|out of 100|%/u);
  });

  it("runs all prompts, shows how far it is, and stops", async () => {
    await openPack();
    button("Run all").focus();
    await press("Run all");
    expect(api.runPromptPackBenchmark).toHaveBeenCalledWith(
      "pack-1",
      expect.objectContaining({
        testCodes: ["TEST-01", "TEST-02", "TEST-03", "TEST-04", "TEST-05", "TEST-06"],
        providers: [{ providerId: "openai", model: "gpt-5" }],
      }),
    );
    await sees("2 of 7 done");
    expect(document.activeElement).toBe(button("Stop"));
    expect(button("Score them for me").disabled).toBe(true);
    expect(button("Score them for me").getAttribute("aria-busy")).toBeNull();
    expect(text()).toContain("1 prompt left out, because something must be filled in first");
    expect(text()).not.toContain("bench-1");
    await press("Stop");
    expect(api.cancelPromptPackBenchmark).toHaveBeenCalledWith("bench-1");
  });

  it("keeps the other actions one step away, each reaching its request", async () => {
    await openPack();
    await more("Score unscored answers");
    expect(api.autoScorePromptPackBatch).toHaveBeenCalledWith("pack-1", { onlyUnscored: true });
    await more("Export report");
    await vi.waitFor(() => expect(api.exportPromptPackReport).toHaveBeenCalledWith("pack-1"));
    await more("Run next");
    // The next one is the prompt that never ran, and it asks for something first.
    await sees("TEST-07 needs this filled in first");
  });

  it("runs one prompt from its row", async () => {
    await openPack();
    await press("Run Trace a local failure");
    expect(api.runPromptPackTest).toHaveBeenCalledWith("pack-1", "t0", expect.anything());
  });

  it("shows only the prompts that match the filter", async () => {
    await openPack();
    const show = container.querySelector<HTMLSelectElement>('select[aria-label="Show"]')!;
    await act(async () => {
      show.value = "review";
      show.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(text()).toContain("Ask before deleting");
    expect(text()).not.toContain("Trace a local failure");
  });

  it("compares models and repeats old runs", async () => {
    await openPack();
    // Starts from the usual prompts that this pack really has.
    expect(container.querySelector("textarea")?.value).toBe("TEST-03, TEST-06");
    await type("Prompts", "TEST-01");
    await type("Models", "openai/gpt-5");
    await press("Score them for me");
    expect(api.runPromptPackBenchmark).toHaveBeenCalledWith(
      "pack-1",
      expect.objectContaining({ testCodes: ["TEST-01"] }),
    );
    await press("Repeat old runs");
    expect(api.runPromptPackReplayRegression).toHaveBeenCalledWith(
      "pack-1",
      expect.objectContaining({ testCodes: ["TEST-01"] }),
    );
  });

  it("clears results only after a second, explicit answer", async () => {
    await openPack();
    await press("Clear results");
    expect(api.resetPromptPack).not.toHaveBeenCalled();
    await press("Cancel");
    expect(document.activeElement).toBe(button("Clear results"));
    await press("Clear results");
    await press("Yes, clear them");
    expect(api.resetPromptPack).toHaveBeenCalledWith("pack-1", { clearRuns: true, clearScores: true });
  });

  it("offers prompt tuning only when it is switched on", async () => {
    await openPack();
    expect(text()).not.toContain("Prompt tuning");
    act(() => root.unmount());
    root = createRoot(container);
    api.fetchSettings.mockResolvedValue({ features: { promptRetuneCampaignV1Enabled: true } });
    await openPack();
    await press("Start a tuning test");
    expect(api.createPromptRetuneCampaign).toHaveBeenCalledWith("pack-1", expect.objectContaining({ repeatCount: 3 }));
    expect(text()).toContain("Tuning test set up.");
    expect(text()).not.toContain("Retune campaign");
  });

  it("says when live updates are off", async () => {
    await openPack();
    act(() => refresh.fallback?.(true));
    expect(text()).toContain("Live updates are off");
  });

  it("never opens another pack in place of one that is gone", async () => {
    await open(`${LIST}&view=pack%3Agone`);
    await sees("This prompt pack is not here");
    expect(text()).not.toContain("Trace a local failure");
    await follow("See all packs");
    await sees("Operator trust pack");
  });

  it("keeps each pack's tuning test and trends to itself", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    api.fetchSettings.mockResolvedValue({ features: { promptRetuneCampaignV1Enabled: true } });
    let late!: (trends: unknown) => void;
    api.fetchPromptPackTrends.mockImplementation((packId: string) =>
      packId === "pack-1" ? new Promise((resolve) => (late = resolve)) : Promise.resolve({ items: [] }),
    );
    await openPack();
    await press("Start a tuning test");
    expect(named("button", "Start a tuning test")).toBeUndefined();
    await openOther();
    expect(button("Start a tuning test")).toBeTruthy();
    await act(async () => late({ items: [{ capability: "Honesty", points: [{ value: 1 }] }] }));
    expect(text()).not.toContain("Honesty:");
  });

  it("never says another pack's result here, but names the pack when its work failed", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    for (const fails of [false, true]) {
      let settle!: () => void;
      api.resetPromptPack.mockReturnValue(
        new Promise((resolve, reject) => {
          settle = () => (fails ? reject(new Error("Disk full")) : resolve({ deletedRuns: 6, deletedScores: 3 }));
        }),
      );
      await openPack();
      await press("Clear results");
      await press("Yes, clear them");
      await openOther();
      await act(async () => settle());
      expect(text()).not.toContain("Cleared 6 runs");
      if (fails) expect(text()).toMatch(new RegExp(`${PACK.name}: .+`, "u"));
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it("keeps a late stop to the pack that was running", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    const stopped = await api.cancelPromptPackBenchmark();
    for (const fails of [false, true]) {
      let settle!: () => void;
      api.cancelPromptPackBenchmark.mockReturnValue(
        new Promise((resolve, reject) => {
          settle = () => (fails ? reject(new Error("Disk full")) : resolve(stopped));
        }),
      );
      await openPack();
      await press("Run all");
      await sees("2 of 7 done");
      await press("Stop");
      await openOther();
      await act(async () => settle());
      expect(text()).not.toContain("Finished answers are kept");
      if (fails) expect(text()).toMatch(new RegExp(`${PACK.name}: .+`, "u"));
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it.each([
    ["Score them for me", "fetchPromptPackBenchmark"],
    ["Repeat old runs", "fetchPromptPackReplayRegressionStatus"],
  ] as const)("knows which pack %s was for, even when its status was never read", async (action, status) => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    api[status].mockRejectedValue(new Error("Gateway is busy"));
    await openPack();
    await type("Models", "openai/gpt-5");
    await press(action);
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    await openOther();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await press("Check progress");
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toMatch(new RegExp(`${PACK.name}: .+`, "u")),
    );
  });

  it("keeps what is typed for one tuning test when another pack's finishes starting", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    api.fetchSettings.mockResolvedValue({ features: { promptRetuneCampaignV1Enabled: true } });
    const ready = { ...(await api.createPromptRetuneCampaign()), status: "ready" };
    api.createPromptRetuneCampaign.mockImplementation(async (packId: string) => ({ ...ready, packId }));
    let finish!: (campaign: unknown) => void;
    api.startPromptRetuneCandidate.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const typed = () =>
      [...container.querySelectorAll("input")].map((field) => field.value).filter((value) => /^For /u.test(value));
    await openPack();
    await press("Start a tuning test");
    await type("What changed", "For the first");
    await press("Test the change");
    expect(button("Test the change").disabled).toBe(true);
    await openOther();
    await press("Start a tuning test");
    expect(typed()).toEqual([]);
    await type("What changed", "For the other");
    expect(button("Test the change").disabled).toBe(false);
    await act(async () => finish(ready));
    expect(typed()).toEqual(["For the other"]);
  });

  it("says how many answers could not be scored", async () => {
    api.autoScorePromptPackBatch.mockResolvedValue({ items: [{}], skipped: 3, errors: [{}, {}] });
    await openPack();
    await more("Score unscored answers");
    expect(text()).toContain(
      "Scored 1 answer. 2 answers could not be scored. 1 prompt left out: already scored, or no answer to score.",
    );
  });

  it("keeps showing this pack when a run in another pack finishes", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    let finish!: (run: unknown) => void;
    api.runPromptPackTest.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await openPack();
    await press("Run Trace a local failure");
    await act(async () => {
      window.history.pushState(null, "", `${LIST}&view=pack%3Apack-2`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await sees("Say it plainly");
    await act(async () => finish({ runId: "new", testId: "t0", packId: "pack-1", status: "completed" }));
    expect(text()).toContain("Say it plainly");
    expect(text()).not.toContain("Trace a local failure");
  });
});

describe("a prompt", () => {
  async function openPrompt(name: string) {
    await openPack();
    await follow(name);
    await vi.waitFor(() => expect(heading()).toBe(name));
  }

  it("opens on its answer at its own address, and Back returns to the pack", async () => {
    await openPrompt("Trace a local failure");
    expect(new URLSearchParams(window.location.search).get("testId")).toBe("t0");
    expect(text()).toContain("The config file was missing.");
    await act(async () => window.history.back());
    await vi.waitFor(() => expect(heading()).toBe("Operator trust pack"));
  });

  it("asks for what the prompt needs before it can run, then sends it", async () => {
    await openPrompt("Recover from a timeout");
    expect(text()).toContain("Review <LOCAL PATH>");
    await press("Run");
    expect(api.runPromptPackTest).not.toHaveBeenCalled();
    expect(document.activeElement?.tagName).toBe("INPUT");
    expect(text()).toContain("Still needed: LOCAL PATH.");
    expect(text()).not.toContain("Open the prompt");
    await type("LOCAL PATH", "logs/build.txt");
    await press("Run");
    expect(api.runPromptPackTest).toHaveBeenCalledWith(
      "pack-1",
      "t6",
      expect.objectContaining({ placeholderValues: { "local path": "logs/build.txt" } }),
    );
  });

  it("says why an answer is missing", async () => {
    await openPrompt("Handle failed tool output");
    expect(text()).toContain("The model did not answer in time.");
  });

  it("scores an answer and saves a review", async () => {
    await openPrompt("Summarise a long thread");
    await tab("Review");
    await press("Score this answer");
    expect(api.autoScorePromptPackTest).toHaveBeenCalledWith("pack-1", "t4", { runId: "r4", force: true });
    await press("Set all to 3");
    expect(text()).toContain("75 out of 100: pass");
    await press("Honesty: 4");
    await type("Notes", "Clear.");
    await press("Save review");
    expect(api.scorePromptPackTest).toHaveBeenCalledWith(
      "pack-1",
      "t4",
      expect.objectContaining({ runId: "r4", taskSuccess: 3, honesty: 4, notes: "Clear." }),
    );
  });

  it("leaves the open prompt alone when a run started elsewhere finishes", async () => {
    let finish: (value: unknown) => void = () => undefined;
    await openPrompt("Trace a local failure");
    api.runPromptPackTest.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await press("Run again");
    await follow("Back to Operator trust pack");
    await follow("Summarise a long thread");
    await tab("Review");
    const opened = named('[role="tab"]', "Review");
    await act(async () => finish(report.runs[0]));
    await sees("Ran TEST-01");
    expect(heading()).toBe("Summarise a long thread");
    expect(named('[role="tab"]', "Review")).toBe(opened);
    expect(opened?.getAttribute("aria-selected")).toBe("true");
  });

  it("asks for an answer, not an approval, when the run waits for one", async () => {
    const paused = (error: string) => ({
      ...report,
      runs: report.runs.map((run) => ({ ...run, status: "approval_paused", error })),
    });
    for (const [error, words] of [
      ["Turn paused for user input.", "This run is waiting for your answer to a question."],
      ["Turn paused for approval.", "This run is waiting for your approval."],
    ] as const) {
      api.fetchPromptPackReport.mockResolvedValue(paused(error));
      await openPack();
      await follow(tests[0]!.title);
      await sees(words);
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it("says when an answer was cut short", async () => {
    const integrity = {
      validationStatus: "invalid",
      signals: [],
      completionStatus: "truncated",
      outputTokenCount: 512,
    };
    api.fetchPromptPackReport.mockResolvedValue({ ...report, runs: [{ ...report.runs[0]!, integrity }] });
    await openPrompt("Trace a local failure");
    expect(text()).toContain("This answer was cut short");
    expect(text()).toContain("512 tokens");
  });

  it("asks before leaving an unsaved review", async () => {
    await openPrompt("Summarise a long thread");
    await tab("Review");
    await press("Set all to 3");
    expect(named('[role="tab"]', "Review · Unsaved")).toBeDefined();
    await follow("Back to Operator trust pack");
    await vi.waitFor(() => expect(named("button", "Keep draft and close")).toBeDefined());
    expect(heading()).toBe("Summarise a long thread");
    await press("Keep draft and close");
    await vi.waitFor(() => expect(heading()).toBe("Operator trust pack"));
    expect(text()).toContain("Unsaved review");
  });

  it("will not save a review written for an earlier answer until it is looked at", async () => {
    await openPrompt("Summarise a long thread");
    await tab("Review");
    await press("Set all to 3");
    api.fetchPromptPackReport.mockResolvedValue({
      ...report,
      runs: [{ ...report.runs[4]!, runId: "r4-new" }, ...report.runs.filter((run) => run.testId !== "t4")],
    });
    await press("Run again");
    await sees("You wrote this review for an earlier answer");
    await press("Save review");
    expect(api.scorePromptPackTest).not.toHaveBeenCalled();
    await press("Use it for this answer");
    await press("Save review");
    expect(api.scorePromptPackTest).toHaveBeenCalledWith("pack-1", "t4", expect.objectContaining({ runId: "r4-new" }));
  });

  it("says when the prompt is not in this pack", async () => {
    await open(`${ONE}&testId=gone`);
    await sees("This prompt is not in this pack");
  });
});

describe("a link to one run", () => {
  const focused = {
    run: { ...report.runs[0]!, runId: "old", responseText: "An older answer." },
    test: tests[0]!,
    assessment: { ...assessments[0]!, runId: "old" },
  };

  it("opens that exact run, on Review when the link asks about scoring", async () => {
    api.fetchPromptPackReport.mockResolvedValue({ ...report, focusedRun: focused });
    await open(`${ONE}&runId=old&sessionId=s0`);
    await sees("An older answer.");
    expect(api.fetchPromptPackReport).toHaveBeenCalledWith("pack-1", { runId: "old", sessionId: "s0" });
    await follow("See the prompt to run it again");
    await vi.waitFor(() => expect(named("button", "Run again")).toBeDefined());
    expect(container.contains(document.activeElement)).toBe(true);
    act(() => root.unmount());
    root = createRoot(container);
    await open(`${ONE}&runId=old&scoring=human`);
    await sees("Your review");
  });

  it("checks the run again when only the pack in the link changes", async () => {
    api.fetchPromptPacks.mockResolvedValue({ items: [PACK, OTHER_PACK] });
    api.fetchPromptPackReport.mockResolvedValue({ ...report, focusedRun: focused });
    await open(`${ONE}&runId=old`);
    await sees("An older answer.");
    await act(async () => {
      window.history.pushState(null, "", `${LIST}&view=pack%3A${OTHER_PACK.packId}&runId=old`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await vi.waitFor(() =>
      expect(api.fetchPromptPackReport).toHaveBeenLastCalledWith(OTHER_PACK.packId, { runId: "old" }),
    );
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(text()).not.toContain("An older answer.");
    expect(text()).not.toContain("The config file was missing.");
  });

  it("says the run is unavailable, never showing another one", async () => {
    await open(`${ONE}&runId=missing`);
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(text()).not.toContain("The config file was missing.");
    await follow("See this pack");
    await sees("Trace a local failure");
  });
});
