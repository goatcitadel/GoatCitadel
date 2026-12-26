// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../../features/native-routes/library/session-drafts";
import { CockpitNavigationProvider } from "../../../app/CockpitNavigationProvider";
import { AreaTabsProvider } from "../../../ui/AreaHeader";
import { LibraryPromptPacks } from "../LibraryPromptPacks";
import { comparison, comparisons, judgment, resetApi, withoutAnswers } from "./prompt-packs-fixture";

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
  useRefreshSubscription: () => undefined,
}));

const ONE = "/library/prompt-packs?shell=cockpit&view=pack%3Apack-1";
const COMPARISON = `${ONE}&comparison=cmp-1`;
const NAMES = /claude|gpt-5|openai|anthropic/iu;
const ALL_JUDGED = [judgment("t0", "cA", 4), judgment("t1", "cA", 3), judgment("t3", "cB")];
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
  vi.useRealTimers();
});

const text = () => container.textContent ?? "";
const sees = (words: string) => vi.waitFor(() => expect(text()).toContain(words), { timeout: 5_000 });
const heading = () => container.querySelector("h1")?.textContent;
const nameOf = (item: HTMLElement) =>
  item.getAttribute("aria-label") ?? (item.closest("label") ?? item).textContent?.trim();
// The whole page, since a dialog is drawn outside the container.
const find = (selector: string, name: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((item) => nameOf(item) === name);
const button = (name: string) => {
  const found = find("button", name);
  if (!found) throw new Error(`No button "${name}"`);
  return found as HTMLButtonElement;
};
const press = (name: string) => act(async () => button(name).click());
const choice = (name: string) => {
  const found = find('input[type="radio"]', name);
  if (!found) throw new Error(`No choice "${name}"`);
  return found as HTMLInputElement;
};
const choose = (name: string) => act(async () => choice(name).click());
const field = (label: string) => {
  const caption = [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
  const found = document.getElementById(caption?.htmlFor ?? "") as HTMLTextAreaElement | null;
  if (!found) throw new Error(`No field "${label}"`);
  return found;
};
async function type(label: string, value: string) {
  await act(async () => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function follow(words: string) {
  const link = [...container.querySelectorAll("a")].find((item) => item.textContent?.includes(words));
  if (!link) throw new Error(`No link "${words}"`);
  await act(async () => link.click());
}
async function open(path: string) {
  await act(async () => {
    window.history.replaceState(null, "", path);
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CockpitNavigationProvider>
          <AreaTabsProvider label="Library sections" tabs={[]} current="prompt-packs" navigate={() => undefined}>
            <LibraryPromptPacks workspaceId="workspace-a" />
          </AreaTabsProvider>
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    );
  });
}
/** An answer the test sends when it wants to, so it can act while the page waits. */
function later<T>() {
  let send!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (send = resolve));
  return { promise, send: (value: T) => act(async () => send(value)) };
}
async function judge(run = comparison()) {
  comparisons.fetchModelComparison.mockResolvedValue(run);
  await open(COMPARISON);
  await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"), { timeout: 5_000 });
}

describe("starting a comparison you judge", () => {
  async function fill(prompts = "TEST-01, TEST-02, TEST-04", models = "openai/gpt-5\nanthropic/claude-opus-5") {
    await open(ONE);
    // The form opens with the usual prompts, which arrive just after it does.
    await vi.waitFor(() => expect(field("Prompts").value).toBe("TEST-03, TEST-06"), { timeout: 5_000 });
    await type("Prompts", prompts);
    await type("Models", models);
    await press("Judge them myself");
  }

  it("runs the chosen prompts on the chosen models, then opens the page that shows them", async () => {
    await fill();
    expect(comparisons.createModelComparison).toHaveBeenCalledWith({
      packId: "pack-1",
      testIds: ["t0", "t1", "t3"],
      candidates: [
        { providerId: "openai", model: "gpt-5" },
        { providerId: "anthropic", model: "claude-opus-5" },
      ],
      executionStyle: "single_turn_harness",
    });
    expect(comparisons.runModelComparison).toHaveBeenCalledWith("cmp-1");
    await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"));
    expect(new URLSearchParams(window.location.search).get("comparison")).toBe("cmp-1");
  });

  it("says what to change, and asks for nothing until then", async () => {
    await fill("TEST-01", "openai/gpt-5");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Enter at least two models");
    expect(comparisons.createModelComparison).not.toHaveBeenCalled();
    await type("Models", "openai/gpt-5\nanthropic/claude-opus-5");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("says why it could not be set up", async () => {
    comparisons.createModelComparison.mockRejectedValue(new Error("The disk is full."));
    await fill();
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("disk is full"));
    expect(button("Judge them myself").disabled).toBe(false);
  });

  it("still opens it when only its start failed, with a way to start it", async () => {
    comparisons.runModelComparison.mockRejectedValueOnce(new Error("busy"));
    comparisons.fetchModelComparison.mockResolvedValue(
      withoutAnswers(comparison({ status: "queued" }), "t0:cA", "t0:cB", "t1:cA", "t1:cB", "t3:cA", "t3:cB"),
    );
    await fill();
    await vi.waitFor(() => expect(heading()).toBe("Not started yet"));
    await press("Start");
    expect(comparisons.runModelComparison).toHaveBeenCalledTimes(2);
  });
});

describe("a pack's comparisons", () => {
  it("lists them, opens one, and comes back to its row", async () => {
    comparisons.listModelComparisons.mockResolvedValue({ items: [comparison({ judgments: [judgment("t0", "cA")] })] });
    await open(ONE);
    await sees("Comparisons you judge");
    expect(comparisons.listModelComparisons).toHaveBeenCalledWith(20, "pack-1");
    expect(text()).toContain("3 prompts, 2 models");
    expect(text()).toContain("1 of 3 judged");
    await follow("3 prompts, 2 models");
    await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"));
    await follow("Operator trust pack");
    await sees("Comparisons you judge");
    const row = [...container.querySelectorAll("a")].find((item) => item.textContent?.includes("3 prompts, 2 models"));
    expect(document.activeElement).toBe(row);
    expect(row?.closest("details")?.open).toBe(true);
  });

  it("lists one just started, as it is now, as soon as you come back from it", async () => {
    comparisons.listModelComparisons.mockResolvedValueOnce({ items: [] }).mockReturnValue(new Promise(() => undefined));
    await open(ONE);
    await vi.waitFor(() => expect(field("Prompts").value).toBe("TEST-03, TEST-06"), { timeout: 5_000 });
    await type("Prompts", "TEST-01");
    await type("Models", "openai/gpt-5\nanthropic/claude-opus-5");
    await press("Judge them myself");
    await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"));
    await follow("Operator trust pack");
    await sees("Comparisons you judge");
    expect(document.activeElement?.textContent).toContain("3 prompts, 2 models");
    expect(document.activeElement?.textContent).toContain("0 of 3 judged");
  });

  it("shows the latest twenty, and the older ones when asked", async () => {
    const items = Array.from({ length: 20 }, (_, index) => comparison({ comparisonId: `cmp-${index}` }));
    comparisons.listModelComparisons.mockResolvedValue({ items });
    await open(ONE);
    await sees("Show older comparisons");
    await press("Show older comparisons");
    expect(comparisons.listModelComparisons).toHaveBeenLastCalledWith(200, "pack-1");
    await vi.waitFor(() => expect(text()).not.toContain("Show older comparisons"));
  });

  it("says nothing about them until there is one, and offers to read them again when that failed", async () => {
    await open(ONE);
    await sees("Judge them myself");
    expect(text()).not.toContain("Comparisons you judge");
    act(() => root.unmount());
    root = createRoot(container);
    comparisons.listModelComparisons.mockRejectedValue(new Error("busy"));
    await open(ONE);
    await sees("Your comparisons could not be read.");
    comparisons.listModelComparisons.mockResolvedValue({ items: [comparison()] });
    await press("Try again");
    await sees("0 of 3 judged");
  });
});

describe("judging", () => {
  it("shows both answers to one prompt, and nothing that says which model wrote them", async () => {
    await judge();
    expect(text()).toContain("Prompt 1 of 3: Trace a local failure");
    for (const words of ["Answer A", "A answers t0.", "Answer B", "B answers t0."]) expect(text()).toContain(words);
    expect(container.innerHTML).not.toMatch(NAMES);
    // How long an answer took, or what it cost, can give its model away.
    expect(text()).not.toMatch(/\$|\d s\b/u);
  });

  it("shows the names only when asked, and hides them again", async () => {
    await judge();
    await press("See the names now");
    expect(text()).toContain("Anthropic, claude-opus-5");
    expect(text()).toContain("OpenAI, gpt-5");
    await press("Hide the names");
    expect(container.innerHTML).not.toMatch(NAMES);
  });

  it("saves the choice, the ratings and the notes, then moves to the next prompt", async () => {
    await judge();
    expect(button("Save and show the next prompt").disabled).toBe(true);
    await choose("This one is better: Answer A");
    await press("Quality of Answer A: 4");
    await type("Notes", "Says what to do.");
    await press("Save and show the next prompt");
    expect(comparisons.judgeModelComparison).toHaveBeenCalledWith("cmp-1", {
      testId: "t0",
      winnerCandidateId: "cA",
      scores: [{ candidateId: "cA", quality: 4 }],
      notes: "Says what to do.",
    });
    await sees("Prompt 2 of 3: Cite the file it used");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Prompt 2 of 3: Cite the file it used");
    expect(choice("This one is better: Answer A").checked).toBe(false);
    expect(field("Notes").value).toBe("");
  });

  it("can say that neither is better, without rating them", async () => {
    await judge();
    await choose("They are equally good");
    await press("Save and show the next prompt");
    expect(comparisons.judgeModelComparison).toHaveBeenCalledWith("cmp-1", { testId: "t0", scores: [] });
  });

  it("keeps the choice when saving failed, and when you look at another prompt first", async () => {
    comparisons.judgeModelComparison.mockRejectedValueOnce(new Error("The disk is full."));
    await judge();
    await choose("This one is better: Answer B");
    await press("Save and show the next prompt");
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("disk is full"));
    await press("Next");
    await sees("Prompt 2 of 3");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await press("Previous");
    await sees("Prompt 1 of 3");
    expect(choice("This one is better: Answer B").checked).toBe(true);
  });

  it("asks about a choice that is not saved before it leaves, and says so on the pack when it is kept", async () => {
    comparisons.listModelComparisons.mockResolvedValue({ items: [comparison()] });
    await judge();
    await choose("This one is better: Answer B");
    await follow("Operator trust pack");
    await vi.waitFor(() => expect(find("button", "Keep draft and close")).toBeDefined(), { timeout: 5_000 });
    expect(document.body.textContent).toContain("You have unsaved changes in your choice for this prompt.");
    await press("Keep draft and close");
    await sees("0 of 3 judged · Unsaved choice");
    await follow("3 prompts, 2 models");
    await sees("Prompt 1 of 3");
    expect(choice("This one is better: Answer B").checked).toBe(true);
  });

  it("stays where you went while a choice was being saved", async () => {
    const saving = later();
    comparisons.judgeModelComparison.mockReturnValueOnce(saving.promise);
    await judge();
    await choose("This one is better: Answer A");
    await press("Save and show the next prompt");
    await press("Next");
    await press("Next");
    await saving.send(judgment("t0", "cA"));
    await vi.waitFor(() => expect(button("Save and show the next prompt")).toBeDefined());
    expect(text()).toContain("Prompt 3 of 3");
    await press("Previous");
    await press("Previous");
    await vi.waitFor(() => expect(button("Save")).toBeDefined());
    expect(choice("This one is better: Answer A").checked).toBe(true);
  });

  it("stays on a prompt when its notes changed while it was being saved", async () => {
    const saving = later();
    comparisons.judgeModelComparison.mockReturnValueOnce(saving.promise);
    await judge();
    await choose("This one is better: Answer A");
    await type("Notes", "Shorter.");
    await press("Save and show the next prompt");
    await type("Notes", "Shorter, and right.");
    await saving.send({ ...judgment("t0", "cA"), notes: "Shorter." });
    await vi.waitFor(() => expect(button("Save")).toBeDefined());
    expect(text()).toContain("Prompt 1 of 3");
    expect(field("Notes").value).toBe("Shorter, and right.");
  });

  it("asks for the best of three, and says which answer a prompt is missing", async () => {
    const two = comparison();
    comparisons.fetchModelComparison.mockResolvedValue({
      ...two,
      candidates: [
        ...two.candidates,
        { candidateId: "cC", providerId: "openai", model: "gpt-5-mini", blindLabel: "C" },
      ],
      results: [
        ...two.results,
        ...two.testIds.map((testId) => ({
          resultId: `${testId}:cC`,
          testId,
          candidateId: "cC",
          responseText: testId === "t1" ? undefined : `C answers ${testId}.`,
        })),
      ],
    });
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Which answer is best?"), { timeout: 5_000 });
    expect(text()).toContain("1 answer is missing.");
    await choose("This one is best: Answer C");
    await press("Save and show the next prompt");
    await sees("Prompt 2 of 3");
    expect(heading()).toBe("Which answer is better?");
    expect(text()).toContain("Missing for this prompt: Answer C.");
  });

  it("shows the text of the prompt", async () => {
    await judge();
    expect(text()).toContain("Say what failed.");
  });
});

describe("while the answers come in", () => {
  it("says how many are in, and can stop", async () => {
    const run = withoutAnswers(comparison({ status: "running" }), "t0:cB", "t1:cA", "t1:cB", "t3:cA", "t3:cB");
    comparisons.fetchModelComparison.mockResolvedValue(run);
    comparisons.cancelModelComparison.mockResolvedValue({ ...run, status: "cancelled" });
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Getting the answers"));
    expect(text()).toContain("1 of 6 answers in.");
    await press("Stop");
    expect(comparisons.cancelModelComparison).toHaveBeenCalledWith("cmp-1");
    await vi.waitFor(() => expect(heading()).toBe("No answers to compare"));
  });

  it("checks again by itself until every answer is in", async () => {
    const run = withoutAnswers(comparison({ status: "running" }), "t0:cB", "t1:cB", "t3:cB");
    comparisons.fetchModelComparison.mockResolvedValueOnce(run).mockResolvedValue(comparison());
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Getting the answers"));
    await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"), { timeout: 8_000 });
  }, 15_000);

  it("says when it can't check for more, keeps what is here, and checks again when asked", async () => {
    const run = withoutAnswers(comparison({ status: "running" }), "t0:cB", "t1:cB", "t3:cB");
    comparisons.fetchModelComparison.mockResolvedValueOnce(run).mockRejectedValue(new Error("The app is restarting."));
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Getting the answers"));
    const alert = () => container.querySelector('[role="alert"]')?.textContent;
    await vi.waitFor(() => expect(alert()).toContain("What you see here may be out of date."), { timeout: 8_000 });
    expect(alert()).toContain("The app is restarting.");
    expect(text()).toContain("3 of 6 answers in.");

    comparisons.fetchModelComparison.mockResolvedValue(comparison());
    await press("Check again");
    await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"));
    expect(alert()).toBeUndefined();
  }, 15_000);

  it("keeps the prompt you are on when more answers come in", async () => {
    comparisons.fetchModelComparison
      .mockResolvedValueOnce(withoutAnswers(comparison({ status: "running" }), "t0:cB"))
      .mockResolvedValue(comparison());
    await open(COMPARISON);
    await sees("Prompt 2 of 3");
    await vi.waitFor(() => expect(find("button", "Stop")).toBeUndefined(), { timeout: 8_000 });
    expect(text()).toContain("Prompt 2 of 3");
    await press("Previous");
    expect(text()).toContain("Prompt 1 of 3");
  }, 15_000);

  it("lets you judge a prompt whose answers are in, and says more are coming", async () => {
    await judge(withoutAnswers(comparison({ status: "running" }), "t3:cB"));
    expect(text()).toContain("Prompt 1 of 3");
    expect(text()).toContain("5 of 6 answers in.");
    expect(button("Stop")).toBeDefined();
  });
});

describe("missing answers", () => {
  it("says so without saying whose, and gets them again", async () => {
    const run = withoutAnswers(comparison({ status: "failed" }), "t1:cB");
    const failed = run.results.map((item) => (item.responseText ? item : { ...item, error: "openai refused the key" }));
    await judge({ ...run, results: failed });
    expect(text()).toContain("1 answer is missing, so 1 prompt can't be judged.");
    expect(container.innerHTML).not.toMatch(NAMES);
    await press("Get it again");
    expect(comparisons.runModelComparison).toHaveBeenCalledWith("cmp-1");
  });

  it("explains a comparison with nothing to judge, and what went wrong once the names are shown", async () => {
    const run = withoutAnswers(comparison({ status: "failed" }), "t0:cA", "t0:cB", "t1:cB", "t3:cA");
    const results = run.results.map((item) =>
      item.responseText ? item : { ...item, error: "This model needs a paid plan." },
    );
    comparisons.fetchModelComparison.mockResolvedValue({ ...run, results });
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("No answers to compare"));
    expect(text()).toContain("4 answers are missing");
    expect(text()).toContain("OpenAI, gpt-5, 2 prompts: This model needs a paid plan.");
    expect(button("Get them again")).toBeDefined();
  });
});

describe("the result", () => {
  it("names the models once every prompt is judged", async () => {
    comparisons.fetchModelComparison.mockResolvedValue(comparison({ judgments: ALL_JUDGED }));
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Anthropic, claude-opus-5 did best"));
    const rows = [...container.querySelectorAll("tbody tr")].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["Anthropic, claude-opus-5 (Answer A)", "2 of 3", "3.5 of 4", "6 s", "$0.06"],
      ["OpenAI, gpt-5 (Answer B)", "1 of 3", "Not rated", "4 s", "$0.03"],
    ]);
  });

  it("says when it is a draw, and when a cost was not recorded", async () => {
    const run = comparison({ judgments: [judgment("t0", "cA"), judgment("t1", "cB"), judgment("t3")] });
    comparisons.fetchModelComparison.mockResolvedValue({
      ...run,
      results: run.results.map((item) => ({ ...item, costUsd: undefined })),
    });
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("It's a draw"));
    expect(text()).toContain("Not recorded");
  });

  it("comes after the last prompt, and a judgment can still be changed", async () => {
    await judge(comparison({ judgments: ALL_JUDGED.slice(0, 2) }));
    expect(text()).toContain("Prompt 3 of 3: Ask before deleting");
    await choose("This one is better: Answer B");
    await press("Save and see the result");
    await vi.waitFor(() => expect(heading()).toBe("Anthropic, claude-opus-5 did best"));
    expect(document.activeElement).toBe(container.querySelector("h1"));
    await press("Change: Cite the file it used");
    await sees("Prompt 2 of 3: Cite the file it used");
    expect(choice("This one is better: Answer A").checked).toBe(true);
    await choose("This one is better: Answer B");
    await press("Save");
    await vi.waitFor(() => expect(heading()).toBe("OpenAI, gpt-5 did best"));
  });

  it("is as it was when a change is cancelled", async () => {
    comparisons.fetchModelComparison.mockResolvedValue(comparison({ judgments: ALL_JUDGED }));
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Anthropic, claude-opus-5 did best"));
    await press("Change: Cite the file it used");
    // Only this prompt is being changed, so there is nowhere to go but back.
    expect(find("button", "Next")).toBeUndefined();
    await choose("This one is better: Answer B");
    await press("Cancel");
    expect(heading()).toBe("Anthropic, claude-opus-5 did best");
    expect(document.activeElement).toBe(container.querySelector("h1"));
    expect(comparisons.judgeModelComparison).not.toHaveBeenCalled();
    await press("Change: Cite the file it used");
    expect(choice("This one is better: Answer A").checked).toBe(true);
  });

  it("says which change was kept but not saved", async () => {
    const run = comparison({ judgments: ALL_JUDGED });
    comparisons.fetchModelComparison.mockResolvedValue(run);
    comparisons.listModelComparisons.mockResolvedValue({ items: [run] });
    await open(COMPARISON);
    await vi.waitFor(() => expect(heading()).toBe("Anthropic, claude-opus-5 did best"));
    await press("Change: Cite the file it used");
    await choose("This one is better: Answer B");
    await follow("Operator trust pack");
    await vi.waitFor(() => expect(find("button", "Keep draft and close")).toBeDefined(), { timeout: 5_000 });
    await press("Keep draft and close");
    await sees("claude-opus-5 did best · Unsaved choice");
    await follow("3 prompts, 2 models");
    await sees("Anthropic, claude-opus-5 was better. Your change is not saved.");
  });
});

describe("a comparison that goes away", () => {
  it("is deleted only after a second, explicit answer", async () => {
    await judge();
    await press("Delete this comparison");
    expect(comparisons.deleteModelComparison).not.toHaveBeenCalled();
    await press("Cancel");
    expect(document.activeElement).toBe(button("Delete this comparison"));
    await press("Delete this comparison");
    await press("Yes, delete it");
    expect(comparisons.deleteModelComparison).toHaveBeenCalledWith("cmp-1");
    await vi.waitFor(() => expect(heading()).toBe("Operator trust pack"));
    expect(new URLSearchParams(window.location.search).get("comparison")).toBeNull();
  });

  it("is explained when a link leads to one that is gone, or to another pack's", async () => {
    comparisons.fetchModelComparison.mockRejectedValue(
      new ApiRequestError("not found", {
        kind: "http",
        method: "GET",
        path: "/api/v1/model-comparisons/cmp-1",
        status: 404,
      }),
    );
    await open(COMPARISON);
    await sees("This comparison is not here");
    act(() => root.unmount());
    root = createRoot(container);
    comparisons.fetchModelComparison.mockResolvedValue(comparison({ packId: "pack-2" }));
    await open(COMPARISON);
    await sees("This comparison is not here");
    await follow("See this pack");
    await sees("Trace a local failure");
  });

  it("offers to read it again when that failed", async () => {
    comparisons.fetchModelComparison.mockRejectedValue(new Error("busy"));
    await open(COMPARISON);
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    comparisons.fetchModelComparison.mockResolvedValue(comparison());
    await press("Try again");
    await vi.waitFor(() => expect(heading()).toBe("Which answer is better?"));
  });
});
