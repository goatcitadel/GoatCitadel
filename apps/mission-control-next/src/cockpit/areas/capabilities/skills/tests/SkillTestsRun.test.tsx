// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CapabilitySkillItem, SkillTestResult } from "@goatcitadel/contracts";
import { __resetSessionDraftsForTests } from "../../../../../features/native-routes/library/session-drafts";
import { SkillTests } from "./SkillTests";
import { api, catalog, NOW, refusal, resetFixture, skill, TESTS, theirs } from "./skill-tests-fixture";
import { createPage } from "./skill-tests-page-fixture";

vi.mock(
  "@goatcitadel/mission-control-shared/api/capability-skill-tests",
  async () => (await import("./skill-tests-fixture")).api,
);
vi.mock("@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog", async () => {
  const { catalog } = await import("./skill-tests-fixture");
  return { useProviderModelCatalog: () => catalog };
});
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeCitadelId: "default", activeWorkspaceId: "ws-1", showTechnicalDetails: false }),
}));
vi.mock("@goatcitadel/mission-control-shared/api/platform", async (original) => ({
  ...(await original<object>()),
  fetchLlmConfig: vi.fn(async () => ({
    providerConfigs: [{ providerId: "anthropic", label: "Anthropic" }],
    providers: [],
  })),
  fetchLlmModels: vi.fn(async () => ({
    items: [
      { id: "claude-large", label: "Claude Large" },
      { id: "claude-small", label: "Claude Small" },
    ],
  })),
}));
const features = vi.hoisted(() => ({ skillsInChat: true }));
vi.mock("../../../settings/feature-switches", async (original) => ({
  ...(await original<object>()),
  useFeatureSwitchOn: () => features.skillsInChat,
}));

let item: CapabilitySkillItem;
let page: ReturnType<typeof createPage>;

// The page loads this only when an answer is opened. How long that takes is not what these tests are about.
beforeAll(async () => {
  await import("@goatcitadel/mission-control-shared/components/chat/AssistantMessageRenderer");
}, 120_000);
beforeEach(() => {
  resetFixture();
  __resetSessionDraftsForTests();
  features.skillsInChat = true;
  item = skill();
  theirs.change({ version: 1, tests: TESTS });
  page = createPage(() => <SkillTests item={item} />);
});
afterEach(async () => {
  vi.useRealTimers();
  await page.remove();
});

type Answer = Omit<SkillTestResult, "finishedAt">;
/** Answers come in on the other side, and the page looks again. */
async function comesIn(result: Answer) {
  theirs.answer(result);
  await act(async () => page.client.refetchQueries({ type: "active" }));
  await page.settle();
}
const RUN_A = `Run: ${TESTS[0].request}`;
const RUN_B = `Run: ${TESTS[1].request}`;
const GOOD: Answer = {
  testId: "a",
  outcome: "passed",
  answer: "All of it.",
  providerId: "anthropic",
  model: "claude-large",
};
const BAD: Answer = {
  ...GOOD,
  testId: "b",
  outcome: "missing",
  missing: ["issue numbers"],
  answer: "Some **of** it.",
};

describe("running the tests", () => {
  it("asks a model for each, follows the answers, and says how they did", async () => {
    await page.open();
    await page.press("Run the tests");
    expect(api.runSkillTests).toHaveBeenCalledWith({ workspaceId: "ws-1", skillId: "release-notes" });
    expect(page.text()).toContain("0 of 2 done. You can leave this page.");
    expect(page.container.querySelector("progress")?.max).toBe(2);
    expect(page.button(RUN_A).getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(page.button("Stop"));

    await comesIn(GOOD);
    expect(page.text()).toContain("1 of 2 done.");
    expect(page.rows()[0]).toContain("Passed");
    expect(page.button(RUN_A).disabled).toBe(true);
    expect(page.said()).toBe("");

    await comesIn(BAD);
    expect(page.rows()[1]).toContain("Missing: issue numbers");
    expect(page.text()).toContain("1 of 2 tests passed.");
    expect(page.said()).toBe("1 of 2 tests passed.");
    expect(page.container.querySelector("progress")).toBeNull();
    expect(document.activeElement).toBe(page.button("Run the tests"));
    expect(page.button(RUN_A).disabled).toBe(false);
  });

  it("reads the answers by itself while they come in, and stops reading after the last", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    theirs.change({ run: { runId: "r", status: "running", testIds: ["a"], startedAt: NOW } });
    await page.open();
    expect(page.text()).toContain("0 of 1 done.");
    theirs.answer(GOOD);
    await page.settle(2_100);
    expect(page.text()).toContain("1 of 2 tests passed. 1 test hasn't run yet.");
    const reads = api.fetchSkillTests.mock.calls.length;
    await page.settle(10_000);
    expect(api.fetchSkillTests).toHaveBeenCalledTimes(reads);
  });

  it("runs one test alone, and leaves the other results", async () => {
    theirs.change({ results: [{ ...BAD, finishedAt: NOW }] });
    await page.open();
    await page.press(RUN_A);
    expect(api.runSkillTests).toHaveBeenCalledWith({ workspaceId: "ws-1", skillId: "release-notes", testId: "a" });
    expect(page.rows()[1]).toContain("Missing: issue numbers");
    expect(page.text()).toContain("0 of 1 done.");
    expect(page.button(RUN_A).getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(page.button(RUN_A));
    await comesIn(GOOD);
    expect(page.button(RUN_A).hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(page.button(RUN_A));
  });

  it("stops, and keeps what came in", async () => {
    await page.open();
    await page.press("Run the tests");
    await comesIn(GOOD);
    await page.press("Stop");
    expect(api.stopSkillTests).toHaveBeenCalledWith({ workspaceId: "ws-1", skillId: "release-notes", runId: "run-1" });
    expect(page.rows()[0]).toContain("Passed");
    const standing = "1 of 2 tests passed. The run was stopped before 1 test was done.";
    expect(page.text()).toContain(standing);
    expect(page.said()).toBe(standing);
    expect(document.activeElement).toBe(page.button("Run the tests"));
  });

  it.each([
    ["another test is left", TESTS],
    ["no test is left", TESTS.slice(0, 1)],
  ])("can be stopped until it is over when its tests are removed and %s", async (_what, tests) => {
    theirs.change({ tests });
    await page.open();
    await page.press(RUN_A);
    await page.press(`Edit: ${TESTS[0].request}`);
    await page.press("Remove this test");
    await page.press("Yes, remove it");
    expect(page.text()).toContain("This run's tests were removed, so the run is ending.");
    expect(page.text()).not.toContain("0 of 0");
    expect(page.container.querySelector("progress")).toBeNull();
    expect(page.names()).not.toContain("Run the tests");
    await page.press("Stop");
    expect(api.stopSkillTests).toHaveBeenCalledWith({ workspaceId: "ws-1", skillId: "release-notes", runId: "run-1" });
    expect(page.text()).not.toContain("the run is ending");
    expect(page.names()).not.toContain("Stop");
  });

  it("goes on while the panel is closed", async () => {
    await page.open();
    await page.press("Run the tests");
    await page.close();
    theirs.answer(GOOD);
    await page.open();
    expect(page.text()).toContain("1 of 2 done.");
    expect(document.activeElement).toBe(document.body);
  });

  it("says that a restart cut a run off", async () => {
    theirs.change({ run: { runId: "r", status: "interrupted", testIds: ["a", "b"], startedAt: NOW } });
    await page.open();
    expect(page.text()).toContain("The run was cut off before 2 tests were done.");
    expect(page.names()).toContain("Run the tests");
  });

  it("gives the reason of a refusal where it was asked", async () => {
    await page.open();
    api.runSkillTests.mockRejectedValueOnce(refusal("A Citadel rule stops this."));
    await page.press(RUN_B);
    expect(page.rows()[1]).toContain("A Citadel rule stops this.");
    api.runSkillTests.mockRejectedValueOnce(refusal("Today's spending limit is reached."));
    await page.press("Run the tests");
    expect(page.alerts()).toEqual(["Today's spending limit is reached."]);
    expect(page.rows().join()).not.toContain("spending limit");
  });

  it("drops the reason that another run was going on once that run is over", async () => {
    await page.open();
    await api.runSkillTests({ workspaceId: "ws-1", skillId: "release-notes" });
    const reason = "These tests are already running. Wait until they are done, or stop them first.";
    api.runSkillTests.mockRejectedValueOnce(refusal(reason));
    await page.press("Run the tests");
    await comesIn(GOOD);
    expect(page.text()).toContain("1 of 2 done.");
    expect(page.alerts()).toEqual([reason]);
    await comesIn(BAD);
    expect(page.said()).toBe("1 of 2 tests passed.");
    expect(page.alerts()).toEqual([]);
  });
});

describe("a result", () => {
  const show = async (result: Partial<SkillTestResult>) => {
    theirs.change({ results: [{ ...GOOD, finishedAt: new Date().toISOString(), ...result }] });
    await page.open();
    return page.rows()[0];
  };

  it("names the model, the time it took and what it cost", async () => {
    await show({ durationMs: 4_200, costUsd: 0.034 });
    await page.until(() => expect(page.rows()[0]).toContain("Claude Large · Anthropic · 4 s · $0.03 · just now"));
  });

  it("never shows an unknown cost as an amount, nor a small one as nothing", async () => {
    expect(await show({ durationMs: 900 })).toContain("900 ms · cost unknown · ");
    await page.close();
    expect(await show({ costUsd: 0.0004 })).toContain(" · <$0.01 · ");
  });

  it("keeps the answer folded away, then shows it as text that can't do anything", async () => {
    const row = await show({ answer: "**Upgrade** steps\n\n<img src=x onerror=alert(1)><script>alert(1)</script>" });
    expect(row).not.toContain("steps\n");
    expect(page.container.querySelector("strong")?.textContent).not.toBe("Upgrade");
    await page.unfold("The answer");
    await page.until(() => expect(page.rows()[0]).toContain("Upgrade steps"));
    expect(page.container.querySelector("img, script")).toBeNull();
  });

  it("says why there is no answer, and which model wasn't asked", async () => {
    const row = await show({
      outcome: "no_answer",
      reason: "This skill is off.",
      answer: undefined,
      model: undefined,
      providerId: undefined,
    });
    expect(row).toContain("This skill is off.");
    expect(row).not.toContain("cost unknown");
    expect(page.text()).toContain("0 of 2 tests passed. 1 test got no answer. 1 test hasn't run yet.");
    expect(page.names().join()).not.toContain("Fix it in Chat");
  });

  it("says when another model answered, and when the answer was cut off", async () => {
    const row = await show({ modelNote: "Claude Huge isn't available.", cutOff: true });
    expect(row).toContain("Claude Huge isn't available.");
    expect(row).toContain("The model ran out of room, so its answer isn't complete.");
  });

  it.each([
    [["test"], "This test was changed after this answer."],
    [["skill"], "The skill was changed after this answer."],
    [["test", "skill"], "This test and the skill were changed after this answer."],
  ] as const)("says when it is about an older version: %s", async (changedSince, words) => {
    expect(await show({ ...BAD, testId: "a", missing: ["x"], changedSince: [...changedSince] })).toContain(words);
    // What an older answer left out may be long fixed.
    expect(page.names().join()).not.toContain("Fix it in Chat");
  });

  it("says when GoatCitadel can't compare the skill", async () => {
    expect(await show({ ...BAD, testId: "a", missing: ["x"], skillUnchecked: true })).toContain(
      "GoatCitadel can't tell whether the skill was changed after this answer.",
    );
  });
});

describe("a skill that can't run", () => {
  const OFF_FOR_GOOD = "This skill is off, so its tests can't run.";
  const cases: Array<[string, Partial<CapabilitySkillItem>, string]> = [
    ["off", { state: "off", callable: false }, "This skill is off. Switch it on above, then run its tests."],
    ["off without a switch", { state: "off", callable: false, switchable: false }, OFF_FOR_GOOD],
    ["off and pinned", { state: "off", callable: false, pinned: true }, OFF_FOR_GOOD],
    [
      "removed with its plugin",
      { state: "off", callable: false, switchable: false, removedWithPlugin: { name: "Meeting tools" } },
      "This skill was removed with its plugin, so its tests can't run.",
    ],
    ["left out", { leftOutOfWorkspace: true, callable: false }, "skill choices leave this skill out"],
    ["not reviewed", { callable: false }, "The AI can't use this skill yet, so its tests can't run."],
  ];
  it.each(cases)("says why when it is %s, and tests can still be written", async (_name, state, words) => {
    item = skill(state);
    await page.open();
    expect(page.text()).toContain(words);
    expect(page.names()).toEqual([
      `Edit: ${TESTS[0].request}`,
      `Edit: ${TESTS[1].request}`,
      "Add a test",
      "Suggest tests",
    ]);
  });

  it("links to the switch when skills are off in Chat", async () => {
    features.skillsInChat = false;
    await page.open();
    expect(page.text()).toContain("Skills in Chat is turned off, so tests can't run.");
    expect(page.container.querySelector("a")?.getAttribute("href")).toContain("/settings/advanced");
    expect(page.names()).not.toContain("Run the tests");
  });

  it("still follows a run that began before", async () => {
    item = skill({ state: "off", callable: false });
    theirs.change({ run: { runId: "r", status: "running", testIds: ["a"], startedAt: NOW } });
    await page.open();
    expect(page.text()).toContain("0 of 1 done.");
    expect(page.names()).toContain("Stop");
  });
});

describe("the model", () => {
  it("is a new chat's until another one is picked, which then answers the tests", async () => {
    await page.open();
    expect(page.text()).toContain("Model: same as a new chat");
    await page.unfold("Model:");
    const options = () => [...page.container.querySelectorAll("option")].map((option) => option.textContent);
    expect(options()).toEqual(["Same as a new chat", "Anthropic", "On this computer"]);

    await page.fill("Provider", "anthropic");
    await page.until(() => expect(options().slice(3)).toEqual(["Claude Large", "Claude Small"]));
    await page.fill("Model", "claude-small");
    expect(page.text()).toContain("Model: Claude Small · Anthropic");
    expect(options().slice(3)).toEqual(["Claude Large", "Claude Small"]);
    await page.press("Run the tests");
    expect(api.runSkillTests).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: "anthropic", model: "claude-small" }),
    );
  });

  it("stays picked while the panel is closed, and can be given back", async () => {
    await page.open();
    await page.unfold("Model:");
    await page.fill("Provider", "local");
    await page.reopen();
    expect(page.text()).toContain("Model: small-model");
    await page.unfold("Model:");
    await page.fill("Provider", "");
    expect(page.text()).toContain("Model: same as a new chat");
    await page.press(RUN_A);
    expect(api.runSkillTests).toHaveBeenLastCalledWith({ workspaceId: "ws-1", skillId: "release-notes", testId: "a" });
  });

  it("still shows the picked one when its provider lost its key since", async () => {
    await page.open();
    await page.unfold("Model:");
    await page.fill("Provider", "anthropic");
    catalog.providers = catalog.providers.map((provider) => ({ ...provider, hasApiKey: false }));
    await page.reopen();
    await page.unfold("Model:");
    expect(page.field("Provider").value).toBe("anthropic");
  });

  it("says where to set one up when there is none, and when they can't be read", async () => {
    catalog.providers = [];
    await page.open();
    await page.unfold("Model:");
    expect(page.text()).toContain("No other model is set up yet. Set one up in Settings › Models.");
    expect(page.container.querySelector("details a")?.getAttribute("href")).toContain("/settings/models");

    catalog.error = "Unreachable";
    await page.reopen();
    await page.unfold("Model:");
    expect(page.text()).toContain("Your models couldn't be read.");
    await page.press("Try again");
    expect(catalog.reload).toHaveBeenCalled();
  });
});
