// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../../../features/native-routes/library/session-drafts";
import { hasDirtySections } from "../../../../../features/native-routes/library/use-form-dirty";
import { SkillTests } from "./SkillTests";
import { api, CHANGED_ELSEWHERE, refusal, resetFixture, skill, TESTS, theirs } from "./skill-tests-fixture";
import { createPage } from "./skill-tests-page-fixture";

vi.mock(
  "@goatcitadel/mission-control-shared/api/capability-skill-tests",
  async () => (await import("./skill-tests-fixture")).api,
);
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeCitadelId: "default", activeWorkspaceId: "ws-1", showTechnicalDetails: false }),
}));
vi.mock("../../../settings/feature-switches", async (original) => ({
  ...(await original<object>()),
  useFeatureSwitchOn: () => true,
}));

let page: ReturnType<typeof createPage>;

beforeEach(() => {
  resetFixture();
  __resetSessionDraftsForTests();
  page = createPage(() => <SkillTests item={skill()} />);
});
afterEach(() => page.remove());

const ASK = "What you'd ask";
const MENTION = "A good answer must mention";
const EDIT_A = `Edit: ${TESTS[0].request}`;
const EDIT_B = `Edit: ${TESTS[1].request}`;

/** Holds the next save until it is released, and then refuses it if there is a reason. */
function holdSave(refused?: Error) {
  const save = api.saveSkillTests.getMockImplementation()!;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  api.saveSkillTests.mockImplementationOnce(async (request) => {
    await released;
    if (refused) throw refused;
    return await save(request);
  });
  return async () => {
    release();
    await page.settle();
  };
}

it("says what tests do, and offers a first one instead of a run", async () => {
  await page.open();
  expect(page.text()).toContain(
    "Tests run without GoatCitadel's tools. A model with a web search of its own may still search.",
  );
  expect(page.text()).toContain("A model with a web search of its own may still search.");
  expect(page.names()).toEqual(["Add a test", "Suggest tests"]);
});

describe("adding a test", () => {
  it("saves what is typed, one thing per line, and hands the keyboard back", async () => {
    await page.open();
    await page.press("Add a test");
    expect(document.activeElement).toBe(page.field(ASK));
    await page.fill(ASK, "  Summarize this release\n");
    await page.fill(MENTION, "breaking changes\n\n upgrade  steps ");
    await page.press("Add");

    expect(theirs.now.tests).toEqual([
      { testId: "new-1", request: "Summarize this release", mustMention: ["breaking changes", "upgrade steps"] },
    ]);
    expect(page.rows()[0]).toContain("Summarize this releaseMust mention: breaking changes, upgrade steps");
    expect(document.activeElement).toBe(page.button("Add a test"));
    expect(hasDirtySections()).toBe(false);
  });

  it("asks for both parts first", async () => {
    await page.open();
    await page.press("Add a test");
    await page.press("Add");
    expect(page.alerts()).toEqual(["Write what you'd ask.", "Write at least one thing."]);
    expect(document.activeElement).toBe(page.field(ASK));
    await page.fill(ASK, "Summarize");
    await page.fill(MENTION, " \n ");
    await page.press("Add");
    expect(page.alerts()).toEqual(["Write at least one thing."]);
    expect(document.activeElement).toBe(page.field(MENTION));
    expect(api.saveSkillTests).not.toHaveBeenCalled();
  });

  it("says why a test can't be saved, and keeps the text", async () => {
    await page.open();
    await page.press("Add a test");
    await page.fill(ASK, "Use this key");
    await page.fill(MENTION, "ok");
    api.saveSkillTests.mockRejectedValueOnce(refusal("This looks like it contains a key or password."));
    await page.press("Add");
    expect(page.alerts()).toEqual(["This looks like it contains a key or password."]);
    expect(page.field(ASK).value).toBe("Use this key");
  });

  it("gives up on Cancel, and leaves nothing unsaved behind", async () => {
    await page.open();
    await page.press("Add a test");
    await page.fill(ASK, "Never mind");
    await page.press("Cancel");
    expect(hasDirtySections()).toBe(false);
    expect(document.activeElement).toBe(page.button("Add a test"));
    await page.press("Add a test");
    expect(page.field(ASK).value).toBe("");
  });

  it("keeps the open form and its text when the panel is closed and opened again", async () => {
    await page.open();
    await page.press("Add a test");
    await page.fill(ASK, "Half a thought");
    await page.reopen();
    expect(page.field(ASK).value).toBe("Half a thought");
    // Opening the panel must not take the keyboard to the form by itself.
    expect(document.activeElement).toBe(document.body);
  });

  it("still waits for its save when the panel is shown larger meanwhile", async () => {
    const release = holdSave();
    await page.open();
    await page.press("Add a test");
    await page.fill(ASK, "Summarize");
    await page.fill(MENTION, "dates");
    await page.press("Add");
    await page.reopen();
    // What could be typed here now would go once the first text is saved.
    expect(page.field(ASK)).toMatchObject({ value: "Summarize", readOnly: true });
    expect(page.names()).toContain("Saving…");
    await release();
    expect(page.rows()).toHaveLength(1);
    expect(page.container.querySelector("textarea")).toBeNull();
    expect(hasDirtySections()).toBe(false);
  });

  it("says why it couldn't be saved, also when the panel was closed meanwhile", async () => {
    const release = holdSave(refusal("This looks like it contains a key or password."));
    await page.open();
    await page.press("Add a test");
    await page.fill(ASK, "Use this key");
    await page.fill(MENTION, "ok");
    await page.press("Add");
    await page.close();
    await release();
    await page.open();
    expect(page.alerts()).toEqual(["This looks like it contains a key or password."]);
    expect(page.field(ASK)).toMatchObject({ value: "Use this key", readOnly: false });
    // It was read. By the next time it may be long fixed.
    await page.reopen();
    expect(page.alerts()).toEqual([]);
  });
});

describe("changing a test", () => {
  beforeEach(() => theirs.change({ version: 4, tests: TESTS }));

  it("starts from what is saved and changes only that test", async () => {
    await page.open();
    await page.press(EDIT_A);
    expect(document.activeElement).toBe(page.field(ASK));
    expect(page.field(MENTION).value).toBe("breaking changes\nupgrade steps");
    await page.fill(MENTION, "breaking changes");
    await page.press("Save");
    expect(theirs.now.tests).toEqual([{ ...TESTS[0], mustMention: ["breaking changes"] }, TESTS[1]]);
    expect(document.activeElement).toBe(page.button(EDIT_A));
  });

  it("is refused when another window saved first: the text stays, the list shows the latest", async () => {
    await page.open();
    await page.press(EDIT_A);
    await page.fill(ASK, "Summarize it briefly");
    theirs.change({ version: 5, tests: [...TESTS, { testId: "c", request: "From elsewhere", mustMention: ["x"] }] });
    await page.press("Save");
    expect(page.alerts()).toEqual([CHANGED_ELSEWHERE]);
    expect(page.field(ASK).value).toBe("Summarize it briefly");
    expect(page.rows().at(-1)).toContain("From elsewhere");

    await page.press("Save");
    expect(page.alerts()).toEqual([]);
    expect(theirs.now.tests.map(({ request }) => request)).toEqual([
      "Summarize it briefly",
      TESTS[1].request,
      "From elsewhere",
    ]);
  });

  it("shows what another window made of the same test", async () => {
    await page.open();
    await page.press(EDIT_A);
    await page.fill(ASK, "Mine");
    theirs.change({ version: 5, tests: [{ ...TESTS[0], request: "Theirs", mustMention: ["speed"] }, TESTS[1]] });
    await page.press("Save");
    expect(page.text()).toContain("This test was changed in another window. It now reads: Theirs");
    expect(page.text()).toContain("Must mention: speed");
    await page.press("Save");
    expect(theirs.now.tests[0]?.request).toBe("Mine");
  });

  it("keeps the form of a test that another window removed, and adds it again", async () => {
    await page.open();
    await page.press(EDIT_A);
    await page.fill(ASK, "Mine");
    theirs.change({ version: 5, tests: [TESTS[1]] });
    await page.press("Save");
    expect(page.text()).toContain("This test was removed in another window. Saving adds it again.");
    expect(page.field(ASK).value).toBe("Mine");
    expect(page.names()).not.toContain("Remove this test");
    // Its row went to the end of the list, and the keyboard went with it.
    expect(document.activeElement).toBe(page.button("Save"));
    await page.press("Save");
    expect(theirs.now.tests.map(({ request }) => request)).toEqual([TESTS[1].request, "Mine"]);
    expect(page.container.querySelector("textarea")).toBeNull();
  });

  it("removes a test only after asking", async () => {
    await page.open();
    await page.press(EDIT_A);
    await page.press("Remove this test");
    expect(page.text()).toContain("Remove this test and its result? You can't get them back.");
    expect(document.activeElement).toBe(page.button("Cancel"));
    await page.press("Cancel");
    expect(theirs.now.tests).toHaveLength(2);
    await page.press("Remove this test");
    await page.press("Yes, remove it");
    expect(theirs.now.tests).toEqual([TESTS[1]]);
    expect(page.rows()).toHaveLength(1);
    expect(document.activeElement).toBe(page.button(EDIT_B));
  });

  it("still waits for a removal when the panel is shown larger meanwhile", async () => {
    const release = holdSave();
    await page.open();
    await page.press(EDIT_A);
    await page.press("Remove this test");
    await page.press("Yes, remove it");
    await page.reopen();
    expect(page.field(ASK)).toMatchObject({ readOnly: true });
    // Not the buttons of a form that can be saved: that would bring the test back.
    expect(page.names().slice(0, 2)).toEqual(["Removing…", "Cancel"]);
    await release();
    expect(page.rows()).toHaveLength(1);
    expect(page.container.querySelector("textarea")).toBeNull();
  });

  it("leaves a test in place when it can't be removed, and says why", async () => {
    await page.open();
    await page.press(EDIT_A);
    await page.press("Remove this test");
    api.saveSkillTests.mockRejectedValueOnce(refusal("Not now."));
    await page.press("Yes, remove it");
    expect(page.alerts()).toEqual(["Not now."]);
    expect(page.names()).toContain("Yes, remove it");
    expect(theirs.now.tests).toHaveLength(2);
  });
});

describe("tests that can't be read", () => {
  it("says so and reads them again", async () => {
    api.fetchSkillTests.mockRejectedValueOnce(refusal("Broken", 500));
    await page.open();
    expect(page.alerts()[0]).toContain("This skill's tests couldn't load.");
    theirs.change({ tests: TESTS });
    await page.press("Retry");
    expect(page.rows()).toHaveLength(2);
    expect(page.alerts()).toEqual([]);
  });

  it("keeps the list when reading it again fails, and says that it may be old", async () => {
    theirs.change({ tests: TESTS });
    await page.open();
    api.fetchSkillTests.mockRejectedValueOnce(refusal("Broken", 500));
    await act(async () => page.client.invalidateQueries());
    await page.settle();
    expect(page.rows()).toHaveLength(2);
    expect(page.alerts()[0]).toContain("What you see here may be out of date.");
    await page.press("Check again");
    expect(page.alerts()).toEqual([]);
  });
});
