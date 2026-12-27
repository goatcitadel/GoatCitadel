// @vitest-environment happy-dom
import { act } from "react";
import { setGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { createDraftStorageKey, MAX_HYDRATED_MESSAGE_CHARS } from "@goatcitadel/threaded-surface-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { __resetSessionDraftsForTests } from "../../../../../features/native-routes/library/session-drafts";
import { hasDirtySections } from "../../../../../features/native-routes/library/use-form-dirty";
import { preloadCockpitDialogRuntime } from "../../../../ui/Dialog";
import { SkillTests } from "./SkillTests";
import { api, NOW, refusal, resetFixture, skill, TESTS, theirs } from "./skill-tests-fixture";
import { createPage } from "./skill-tests-page-fixture";

vi.mock(
  "@goatcitadel/mission-control-shared/api/capability-skill-tests",
  async () => (await import("./skill-tests-fixture")).api,
);
vi.mock("@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog", async () => {
  const { catalog } = await import("./skill-tests-fixture");
  return { useProviderModelCatalog: () => catalog };
});
const preferences = vi.hoisted(() => ({ activeCitadelId: "default", activeWorkspaceId: "ws-1" }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => preferences }));
vi.mock("@goatcitadel/mission-control-shared/api/platform", async (original) => ({
  ...(await original<object>()),
  fetchLlmConfig: vi.fn(async () => ({ providerConfigs: [], providers: [] })),
  fetchLlmModels: vi.fn(async () => ({ items: [] })),
}));
const chat = vi.hoisted(() => ({ createChatSession: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", async (original) => ({
  ...(await original<object>()),
  ...chat,
}));
vi.mock("../../../settings/feature-switches", async (original) => ({
  ...(await original<object>()),
  useFeatureSwitchOn: () => true,
}));

let page: ReturnType<typeof createPage>;

beforeAll(async () => {
  await preloadCockpitDialogRuntime();
}, 120_000);
beforeEach(() => {
  resetFixture();
  __resetSessionDraftsForTests();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/capabilities/skills?item=skill%3Arelease-notes");
  chat.createChatSession.mockReset().mockResolvedValue({ sessionId: "s-1", workspaceId: "ws-1" });
  page = createPage(() => <SkillTests item={skill()} />);
});
afterEach(() => page.remove());

const FIRST = "Announce version 3";
const SECOND = "Write a short changelog";

describe("suggested tests", () => {
  it("are shown and announced, and none is saved by itself", async () => {
    await page.open();
    await page.press("Suggest tests");
    expect(api.suggestSkillTests).toHaveBeenCalledWith(
      { workspaceId: "ws-1", skillId: "release-notes" },
      { signal: expect.any(AbortSignal) },
    );
    expect(page.text()).toContain("Suggested testsNothing is saved until you add one.");
    expect(page.text()).toContain("3 s · cost unknown");
    expect(page.rows()).toEqual([
      expect.stringContaining("Announce version 3Must mention: new features"),
      expect.stringContaining("Write a short changelogMust mention: issue numbers, date"),
    ]);
    expect(page.said()).toBe("2 tests suggested.");
    expect(theirs.now.tests).toEqual([]);
    expect(document.activeElement).toBe(page.button("Suggest tests"));
  });

  it("can be added, dismissed, or changed first", async () => {
    api.suggestSkillTests.mockResolvedValueOnce({
      suggestions: [FIRST, SECOND, "Third"].map((request) => ({ request, mustMention: ["x"] })),
      providerId: "p",
      model: "m",
      durationMs: 1,
    });
    await page.open();
    await page.press("Suggest tests");
    await page.press(`Add: ${FIRST}`);
    expect(theirs.now.tests).toEqual([{ testId: "new-1", request: FIRST, mustMention: ["x"] }]);
    expect(document.activeElement).toBe(page.button(`Add: ${SECOND}`));

    await page.press(`Dismiss: ${SECOND}`);
    expect(theirs.now.tests).toHaveLength(1);

    await page.press("Edit: Third");
    await page.fill("A good answer must mention", "x\ny");
    await page.press("Add");
    expect(theirs.now.tests.at(-1)).toEqual({ testId: "new-2", request: "Third", mustMention: ["x", "y"] });
    expect(page.text()).not.toContain("Suggested tests");
    expect(document.activeElement).toBe(page.button("Add a test"));
    expect(hasDirtySections()).toBe(false);
  });

  it("are saved one after the other, also when they are added in one go", async () => {
    await page.open();
    await page.press("Suggest tests");
    await act(async () => {
      page.button(`Add: ${FIRST}`).click();
      page.button(`Add: ${SECOND}`).click();
    });
    await page.settle();
    expect(theirs.now.tests.map(({ request }) => request)).toEqual([FIRST, SECOND]);
    expect(page.alerts()).toEqual([]);
  });

  it("wait while the panel is closed, with what was typed over one of them", async () => {
    await page.open();
    await page.press("Suggest tests");
    await page.press(`Edit: ${FIRST}`);
    await page.fill("What you'd ask", "Announce version 4");
    await page.reopen();
    expect(page.field("What you'd ask").value).toBe("Announce version 4");
    // New ones come beside the one that is being rewritten.
    api.suggestSkillTests.mockResolvedValueOnce({
      suggestions: [FIRST, "Fourth", "Fourth"].map((request) => ({ request, mustMention: ["x"] })),
      providerId: "p",
      model: "m",
      durationMs: 1,
    });
    await page.press("Suggest tests");
    expect(page.field("What you'd ask").value).toBe("Announce version 4");
    expect(page.names().filter((name) => name.startsWith("Add"))).toEqual(["Add a test", "Add", "Add: Fourth"]);
  });

  it("can be called off, which ends the model's work and changes nothing", async () => {
    let signal: AbortSignal | undefined;
    api.suggestSkillTests.mockImplementationOnce(
      (_input, options) =>
        new Promise((_resolve, reject) => {
          signal = options?.signal;
          signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    await page.open();
    await page.press("Suggest tests");
    expect(page.button("Reading the skill…").getAttribute("aria-busy")).toBe("true");
    await page.reopen();
    await page.press("Cancel");
    expect(signal?.aborted).toBe(true);
    expect(page.names()).toEqual(["Add a test", "Suggest tests"]);
    expect(document.activeElement).toBe(page.button("Suggest tests"));
    expect(page.alerts()).toEqual([]);
  });

  it("say why they didn't come, and leave everything as it was", async () => {
    await page.open();
    await page.press("Suggest tests");
    const words = "The model's suggestions couldn't be read, so nothing changed. Try again, or pick another model.";
    api.suggestSkillTests.mockRejectedValueOnce(refusal(words));
    await page.press("Suggest tests");
    expect(page.alerts()).toEqual([words]);
    expect(page.rows()).toHaveLength(2);

    // It may be long fixed by the time the panel is opened again.
    await page.reopen();
    expect(page.alerts()).toEqual([]);
    expect(page.rows()).toHaveLength(2);
  });

  it("say once why they didn't come to a panel that was closed meanwhile", async () => {
    let refuse!: (reason: Error) => void;
    api.suggestSkillTests.mockImplementationOnce(() => new Promise((_resolve, reject) => (refuse = reject)));
    await page.open();
    await page.press("Suggest tests");
    await page.close();
    refuse(refusal("Not now."));
    await page.settle();
    await page.open();
    expect(page.alerts()).toEqual(["Not now."]);
    await page.reopen();
    expect(page.alerts()).toEqual([]);
  });
});

describe("Fix it in Chat", () => {
  const FIX = `Fix it in Chat: ${TESTS[0].request}`;
  beforeEach(() =>
    theirs.change({
      tests: TESTS,
      results: [{ testId: "a", outcome: "missing", missing: ["upgrade steps"], answer: "Short.", finishedAt: NOW }],
    }),
  );
  const message = () => window.localStorage.getItem(createDraftStorageKey("ws-1", "s-1"));

  it("opens a new conversation with the message ready, and sends nothing", async () => {
    await page.open();
    await page.press(FIX);
    expect(chat.createChatSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        citadelId: "default",
        mode: "chat",
        title: "Improve the skill Release notes",
      }),
      { originSurface: "chat" },
    );
    await page.until(() => expect(window.location.pathname + window.location.search).toContain("sessionId=s-1"));
    expect(window.location.pathname).toBe("/chat");
    expect(message()).toContain('the skill "Release notes"');
    expect(message()).toContain("> Summarize this release");
    expect(message()).toContain("- upgrade steps");
  });

  it("fits a long request into what Chat's message box takes", async () => {
    theirs.change({ tests: [{ ...TESTS[0], request: "Summarize this document. ".repeat(4_000) }] });
    await page.open();
    await page.press(page.names().find((name) => name.startsWith("Fix it"))!);
    await page.until(() => expect(message()).toContain("(The request goes on, but it is too long for this message.)"));
    expect(message()!.length).toBeLessThanOrEqual(MAX_HYDRATED_MESSAGE_CHARS);
    expect(message()).toContain("- upgrade steps");
  });

  it("is only there for an answer that left something out", async () => {
    theirs.answer({ testId: "b", outcome: "passed" });
    await page.open();
    expect(page.names().filter((name) => name.startsWith("Fix it"))).toEqual([FIX]);
  });

  it("says why it couldn't, and stays here", async () => {
    chat.createChatSession.mockRejectedValueOnce(refusal("Conversations are locked right now."));
    await page.open();
    await page.press(FIX);
    expect(page.alerts()).toEqual(["Conversations are locked right now."]);
    expect(window.location.pathname).toBe("/capabilities/skills");
    expect(message()).toBeNull();
  });

  it("doesn't open a conversation of another workspace", async () => {
    chat.createChatSession.mockResolvedValueOnce({ sessionId: "s-1", workspaceId: "ws-2" });
    await page.open();
    await page.press(FIX);
    expect(page.alerts()).toEqual(["The new conversation isn't in this workspace. Try again."]);
    expect(window.location.pathname).toBe("/capabilities/skills");
  });

  it("leaves nothing for someone else who has signed in meanwhile", async () => {
    onTestFinished(() => setGatewayCallerScope(""));
    chat.createChatSession.mockImplementationOnce(async () => {
      queueMicrotask(() => setGatewayCallerScope("someone-else"));
      return { sessionId: "s-1", workspaceId: "ws-1" };
    });
    await page.open();
    await page.press(FIX);
    await page.settle(50);
    expect(Object.keys(window.localStorage).filter((key) => key.includes("chat.draft"))).toEqual([]);
    expect(window.location.pathname).toBe("/capabilities/skills");
  });

  it("still opens it, once, when the panel is shown larger meanwhile", async () => {
    let create!: () => void;
    chat.createChatSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          create = () => resolve({ sessionId: "s-1", workspaceId: "ws-1" });
        }),
    );
    await page.open();
    await page.press(FIX);
    await page.reopen();
    create();
    await page.until(() => expect(window.location.pathname).toBe("/chat"));
    expect(message()).toContain("- upgrade steps");
    expect(chat.createChatSession).toHaveBeenCalledTimes(1);
  });

  it("doesn't take the person to Chat who has closed the panel meanwhile", async () => {
    let create!: () => void;
    chat.createChatSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          create = () => resolve({ sessionId: "s-1", workspaceId: "ws-1" });
        }),
    );
    await page.open();
    await page.press(FIX);
    await page.close();
    create();
    await page.settle(50);
    await page.open();
    expect(window.location.pathname).toBe("/capabilities/skills");
  });

  it.each([
    ["an addition", 3],
    ["a removal", 1],
  ])("saving while leaving waits for %s that is under way, and does nothing twice", async (step, left) => {
    const save = api.saveSkillTests.getMockImplementation()!;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.saveSkillTests.mockImplementationOnce(async (request) => {
      await released;
      return await save(request);
    });
    await page.open();
    if (step === "an addition") {
      await page.press("Add a test");
      await page.fill("What you'd ask", "Summarize");
      await page.fill("A good answer must mention", "dates");
      await page.press("Add");
    } else {
      await page.press(`Edit: ${TESTS[1].request}`);
      await page.fill("What you'd ask", "Something else");
      await page.press("Remove this test");
      await page.press("Yes, remove it");
    }
    await page.press(FIX);
    const answer = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role*="dialog"] button')].find(
        (item) => item.textContent === "Save and continue",
      );
    await page.until(() => expect(answer()).toBeDefined());
    await act(async () => answer()?.click());
    release();
    await page.until(() => expect(window.location.pathname).toBe("/chat"));
    expect(api.saveSkillTests).toHaveBeenCalledTimes(1);
    expect(theirs.now.tests).toHaveLength(left);
  });

  it("asks about unsaved text first, and doesn't make a second conversation when the person stays", async () => {
    await page.open();
    await page.press("Add a test");
    await page.fill("What you'd ask", "Half a thought");
    await page.press(FIX);
    await page.until(() => expect(document.body.textContent).toContain("Unsaved changes"));
    expect(window.location.pathname).toBe("/capabilities/skills");
    const answers = () => [...document.querySelectorAll<HTMLButtonElement>('[role*="dialog"] button')];
    const choose = async (name: string) => {
      const answer = () => answers().find((item) => item.textContent === name);
      await page.until(() => expect(answer()).toBeDefined());
      await act(async () => answer()?.click());
      await page.until(() => expect(answers()).toEqual([]));
    };
    await choose("Cancel");
    await page.press(FIX);
    await choose("Keep draft and close");
    await page.until(() => expect(window.location.pathname).toBe("/chat"));
    expect(chat.createChatSession).toHaveBeenCalledTimes(1);
  });
});
