// @vitest-environment happy-dom
import { act, useState } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ReviewRunRecord } from "@goatcitadel/contracts";
import { setGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { createDraftStorageKey } from "@goatcitadel/threaded-surface-core";
import { ProjectReviewPage } from "./ProjectReviewPage";
import {
  OPUS,
  PROJECT,
  TERRA,
  clientApi,
  gateway,
  projectReview,
  refusal,
  reviewApi,
  reviewFinding,
  saveReview,
  setUpPage,
} from "./review.test-support";

vi.mock("@goatcitadel/mission-control-shared/api/project-code-reviews", async () => {
  const { reviewApi } = await import("./review.test-support");
  return reviewApi;
});
vi.mock("@goatcitadel/mission-control-shared/api/client", async (original) => {
  const { clientApi } = await import("./review.test-support");
  return { ...(await original<object>()), ...clientApi };
});
vi.mock("@goatcitadel/mission-control-shared/api/platform", async (original) => {
  const { platformApi } = await import("./review.test-support");
  return { ...(await original<object>()), ...platformApi };
});

const page = setUpPage();
const open = (reviewRunId = "review-1") =>
  page.open(
    <ProjectReviewPage project={PROJECT} reviewRunId={reviewRunId} />,
    `/chat/projects/project-1/reviews/${reviewRunId}`,
  );

const base = projectReview();
const byTwo = {
  project: {
    ...base.project!,
    participants: [
      { participantId: "1", ...OPUS },
      { participantId: "2", ...TERRA },
    ],
  },
} satisfies Partial<ReviewRunRecord>;
const readAndChecked: ReviewRunRecord["modelReceipts"] = [
  { role: "reads", ...OPUS, progress: "done" },
  { role: "checks", ...TERRA, progress: "done" },
];
const LATE = "2026-12-26T17:30:00.000Z";

const headings = () => [...page.container().querySelectorAll("h1, h2, h3")].map((heading) => heading.textContent);
const part = (heading: string) => {
  const section = [...page.container().querySelectorAll("section")].find(
    (candidate) => candidate.querySelector("h2")?.textContent === heading,
  );
  if (!section) throw new Error(`No part "${heading}" in: ${headings().join(" | ")}`);
  return section;
};
const finding = (title: string) => {
  const article = [...page.container().querySelectorAll("article")].find(
    (candidate) => candidate.querySelector("h3")?.textContent === title,
  );
  if (!article) throw new Error(`No finding "${title}"`);
  return article;
};

describe("a finished review", () => {
  it("says what was read by which models, and sorts what they found by what it needs", async () => {
    saveReview({
      ...base,
      ...byTwo,
      modelReceipts: readAndChecked,
      changedFiles: Array.from({ length: 9 }, (_, at) => `src/${at}.ts`),
      findings: [
        reviewFinding({ findingId: "empty", title: "The empty basket has no message", severity: "p2" }),
        reviewFinding({
          evidence: [
            {
              path: "src/refunds.ts",
              startLine: 41,
              endLine: 58,
              quote: "-  await pay(order)\n+  await pay(order, key)",
            },
          ],
          suggestedFix: "Send the order's id as the idempotency key.",
        }),
        reviewFinding({
          findingId: "test",
          title: "The price test never runs",
          status: "fix_requested",
          fixSessionId: "session-9",
          fixRequestedAt: "2026-12-26T17:00:00.000Z",
          savedSinceFixRequest: true,
        }),
      ],
    });
    await open();
    await page.sees("9 files, read by Claude Opus 5.6 and GPT-5.6 Terra. 3 findings.");

    expect(headings()).toEqual([
      "Code review of Shop website",
      "Fix before you ship",
      "A refund can be sent twice",
      "Worth fixing",
      "The empty basket has no message",
      "Check the fix",
      "The price test never runs",
    ]);
    const refund = finding("A refund can be sent twice").textContent;
    expect(refund).toContain("src/refunds.ts, lines 41 to 58");
    expect(refund).toContain("+  await pay(order, key)");
    expect(refund).toContain("Suggested fix. Send the order's id as the idempotency key.");
    expect(page.link("Back to Shop website").getAttribute("href")?.split("?")[0]).toBe("/chat/projects/project-1");
  });

  it("says that nothing was found, without calling the changes safe", async () => {
    saveReview(base);
    await open();
    await page.sees("2 files, read by Claude Opus 5.6. No findings.");

    expect(headings()).toEqual(["Code review of Shop website", "Nothing found"]);
    expect(page.text()).toContain("A review can miss things");
  });

  it("names a model once when a hook had it answer for another one too", async () => {
    saveReview({
      ...base,
      ...byTwo,
      modelReceipts: [readAndChecked[0]!, { ...readAndChecked[1]!, ...OPUS }],
    });
    await open();

    await page.sees("2 files, read by Claude Opus 5.6. No findings.");
  });

  it("names the changed files that no model read, and why", async () => {
    saveReview({
      ...base,
      project: { ...base.project!, omittedFiles: [{ path: ".env", reason: "sensitive" }] },
    });
    await open();
    await page.sees("1 file, read by Claude Opus 5.6.");

    expect(page.text()).toContain("1 changed file wasn't read");
    expect(page.text()).toMatch(/\.env.*may hold secrets/u);
  });

  it("says when a later model could not check the findings", async () => {
    saveReview({
      ...base,
      ...byTwo,
      modelReceipts: [
        readAndChecked[0]!,
        { role: "checks", ...TERRA, progress: "failed", detail: "The model provider didn't answer. Try again." },
      ],
      findings: [reviewFinding()],
    });
    await open();
    await page.sees("2 files, read by Claude Opus 5.6. 1 finding.");
    await page.sees("GPT-5.6 Terra couldn't check the findings. The model provider didn't answer. Try again.");
  });

  it("says when the files moved on, and still lets the person act", async () => {
    saveReview({
      ...base,
      project: { ...base.project!, filesSavedSince: ["src/refunds.ts"] },
      findings: [reviewFinding()],
    });
    await open();
    await page.sees("1 file was saved after this review started");

    expect(page.button("Fix it").disabled).toBe(false);
  });

  it("starts another one with the same models and limit, and opens it", async () => {
    saveReview({ ...base, ...byTwo, preflight: { ...base.preflight!, costBudgetUsd: 2 } });
    await open();
    await page.sees("Nothing found");
    await page.press("Review again");

    expect(gateway.started).toEqual([{ models: [OPUS, TERRA], costLimitUsd: 2 }]);
    await vi.waitFor(() => expect(window.location.pathname).toBe("/chat/projects/project-1/reviews/review-2"));
  });

  it("leads to the review that runs instead of starting a second one", async () => {
    saveReview(base);
    saveReview(projectReview({ reviewRunId: "review-2", status: "running", createdAt: LATE }));
    await open();
    await page.sees("Open the running review");

    expect(page.has("button", "Review again")).toBe(false);
    expect(page.link("Open the running review").getAttribute("href")).toContain("/reviews/review-2");
  });
});

describe("handling a finding", () => {
  it("dismisses it where it is, and takes that back", async () => {
    saveReview({ ...base, findings: [reviewFinding()] });
    await open();
    await page.sees("A refund can be sent twice");
    page.button("Not a problem").focus();
    await page.press("Not a problem");

    await vi.waitFor(() => expect(document.activeElement).toBe(page.button("Undo")));
    expect(part("Fix before you ship").contains(page.button("Undo"))).toBe(true);
    expect(gateway.reviews[0]!.findings[0]!.status).toBe("dismissed");
    await page.press("Undo");

    await vi.waitFor(() => expect(document.activeElement).toBe(page.button("Fix it")));
    expect(gateway.reviews[0]!.findings[0]!.status).toBe("open");
  });

  it("makes a task of it and links the task", async () => {
    saveReview({ ...base, findings: [reviewFinding()] });
    await open();
    await page.sees("A refund can be sent twice");
    page.button("Make a task").focus();
    await page.press("Make a task");

    await page.sees("Open the task");
    expect(page.link("Open the task").getAttribute("href")?.split("?")[0]).toBe("/work/tasks/task-1");
    expect(page.has("button", "Fix it")).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.link("Open the task")));
  });

  it("puts the fix request in the message box of a new conversation in the project, unsent", async () => {
    saveReview({ ...base, findings: [reviewFinding({ suggestedFix: "Send the order's id." })] });
    await open();
    await page.sees("A refund can be sent twice");
    await page.press("Fix it");

    await vi.waitFor(() => expect(window.location.pathname).toBe("/chat"));
    expect(window.location.search).toContain("sessionId=session-1");
    expect(gateway.conversations).toEqual([
      expect.objectContaining({ ...PROJECT, title: "Fix: A refund can be sent twice", mode: "chat" }),
    ]);
    const draft = window.localStorage.getItem(createDraftStorageKey(PROJECT.workspaceId, "session-1"));
    expect(draft).toContain("Problem: A refund can be sent twice");
    expect(draft).toContain("Suggested fix: Send the order's id.");
    expect(gateway.reviews[0]!.findings[0]).toMatchObject({ status: "fix_requested", fixSessionId: "session-1" });

    // Chat shows its message box once it has read the conversation.
    const messageBox = document.createElement("textarea");
    messageBox.id = "cockpit-chat-draft";
    messageBox.dataset.session = "session-1";
    page.container().append(messageBox);
    await vi.waitFor(() => expect(document.activeElement).toBe(messageBox));
  });

  it("does nothing in the name of someone else who signs in while the conversation is opened", async () => {
    onTestFinished(() => setGatewayCallerScope(""));
    clientApi.createChatSession.mockImplementationOnce(async (input) => {
      queueMicrotask(() => setGatewayCallerScope("someone-else"));
      return { ...input, sessionId: "session-1" };
    });
    saveReview({ ...base, findings: [reviewFinding()] });
    await open();
    await page.sees("A refund can be sent twice");
    await page.press("Fix it");
    await vi.waitFor(() => expect(page.button("Fix it").disabled).toBe(false));

    expect(Object.keys(window.localStorage).filter((key) => key.includes("chat.draft"))).toEqual([]);
    expect(reviewApi.changeProjectReviewFinding).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/chat/projects/project-1/reviews/review-1");
  });

  it("goes on with the same conversation when the fix could not be noted the first time", async () => {
    reviewApi.changeProjectReviewFinding.mockRejectedValueOnce(new Error("The Gateway is busy."));
    saveReview({ ...base, findings: [reviewFinding()] });
    await open();
    await page.sees("A refund can be sent twice");
    await page.press("Fix it");
    await page.sees("The Gateway is busy.");
    expect(window.location.pathname).toBe("/chat/projects/project-1/reviews/review-1");
    await page.press("Fix it");

    await vi.waitFor(() => expect(window.location.pathname).toBe("/chat"));
    expect(clientApi.createChatSession).toHaveBeenCalledOnce();
  });

  it("links the conversation of a fix that was asked for, and claims nothing about it", async () => {
    const asked = reviewFinding({
      status: "fix_requested",
      fixSessionId: "session-9",
      fixRequestedAt: "2026-12-26T17:00:00.000Z",
    });
    saveReview({ ...base, findings: [asked] });
    await open();
    await page.sees("Fix request prepared.");

    expect(part("Fix before you ship").textContent).toContain("A refund can be sent twice");
    expect(page.link("Open the conversation").getAttribute("href")).toContain("sessionId=session-9");
    expect(page.has("button", "Fix it")).toBe(false);
  });

  it("prepares a request again that was lost before it was sent, in the same conversation", async () => {
    const asked = reviewFinding({
      status: "fix_requested",
      fixSessionId: "session-9",
      fixRequestedAt: "2026-12-26T17:00:00.000Z",
    });
    saveReview({ ...base, findings: [asked] });
    await open();
    await page.sees("Fix request prepared.");
    await page.press("Prepare the request again");

    await vi.waitFor(() => expect(window.location.search).toContain("sessionId=session-9"));
    expect(window.localStorage.getItem(createDraftStorageKey(PROJECT.workspaceId, "session-9"))).toContain(
      "Problem: A refund can be sent twice",
    );
    expect(clientApi.createChatSession).not.toHaveBeenCalled();
    expect(reviewApi.changeProjectReviewFinding).not.toHaveBeenCalled();
  });

  describe("when Chat still holds the conversation, with an empty message box", () => {
    // Chat stays in the document behind other pages, and doesn't read the saved text of its conversation again.
    function KeptMessageBox() {
      const [text, setText] = useState("");
      return (
        <textarea
          id="cockpit-chat-draft"
          data-session="session-9"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      );
    }
    const prepareAgain = async () => {
      const asked = reviewFinding({
        status: "fix_requested",
        fixSessionId: "session-9",
        fixRequestedAt: "2026-12-26T17:00:00.000Z",
      });
      saveReview({ ...base, findings: [asked] });
      await page.open(
        <>
          <ProjectReviewPage project={PROJECT} reviewRunId="review-1" />
          <KeptMessageBox />
        </>,
        "/chat/projects/project-1/reviews/review-1",
      );
      await page.sees("Fix request prepared.");
      await page.press("Prepare the request again");
      const box = page.container().querySelector("textarea")!;
      await vi.waitFor(() => expect(document.activeElement).toBe(box));
      return box;
    };

    it("types the request into it", async () => {
      expect((await prepareAgain()).value).toContain("Problem: A refund can be sent twice");
    });

    it("types nothing when Chat has yet to show words that are saved for it", async () => {
      const key = createDraftStorageKey(PROJECT.workspaceId, "session-9");
      window.localStorage.setItem(key, "Only in refunds.ts, please");

      expect((await prepareAgain()).value).toBe("");
      expect(window.localStorage.getItem(key)).toBe("Only in refunds.ts, please");
    });
  });

  it("offers another review once files were saved after the request", async () => {
    saveReview({
      ...base,
      findings: [
        reviewFinding({
          status: "fix_requested",
          fixRequestedAt: "2026-12-26T17:00:00.000Z",
          savedSinceFixRequest: true,
        }),
      ],
    });
    await open();
    await page.sees("Check the fix");
    const review = [...part("Check the fix").querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("Review again"),
    );
    expect(review).toBeDefined();
    expect(page.text()).toContain("nothing has confirmed the fix");
    expect(page.has("button", "Prepare the request again")).toBe(false);
  });

  it.each([
    ["files were saved, and perhaps committed", true],
    ["no file that it names was saved", false],
  ])("lets the person close it without a later review when %s, and says so", async (_case, savedSinceFixRequest) => {
    const asked = { status: "fix_requested", fixRequestedAt: "2026-12-26T17:00:00.000Z" } as const;
    saveReview({ ...base, findings: [reviewFinding({ ...asked, savedSinceFixRequest })] });
    await open();
    await page.sees("A refund can be sent twice");
    page.button("Close finding").focus();
    await page.press("Close finding");

    await page.sees("Closed by you. No review confirmed the fix.");
    expect(reviewApi.changeProjectReviewFinding).toHaveBeenLastCalledWith(PROJECT, "review-1", "finding-1", {
      kind: "close",
    });
    // The deferred focus handoff outlives the page if the test ends as soon as the text changes.
    await vi.waitFor(() => expect(document.activeElement).toBe(page.button("Undo")));
  });

  it("closes it on the evidence of a later review, which it links", async () => {
    saveReview({
      ...base,
      findings: [
        reviewFinding({
          status: "fix_requested",
          fixRequestedAt: "2026-12-26T17:00:00.000Z",
          savedSinceFixRequest: true,
        }),
      ],
    });
    saveReview(projectReview({ reviewRunId: "review-2", createdAt: LATE }));
    await open();
    await page.sees("Open the later review");
    expect(page.link("Open the later review").getAttribute("href")).toContain("/reviews/review-2");
    page.button("Close finding").focus();
    await page.press("Close finding");

    await page.sees("Closed.");
    expect(page.text()).not.toContain("No review confirmed");
    expect(reviewApi.changeProjectReviewFinding).toHaveBeenLastCalledWith(PROJECT, "review-1", "finding-1", {
      kind: "close",
      followUpReviewRunId: "review-2",
    });
    expect(part("Check the fix").textContent).toContain("Undo");
    await vi.waitFor(() => expect(document.activeElement).toBe(page.link("Open the later review")));
  });

  it("says what went wrong when a change is refused, and shows how the finding stands", async () => {
    reviewApi.changeProjectReviewFinding.mockImplementationOnce(async () => {
      saveReview({ ...base, findings: [reviewFinding({ status: "accepted", linkedTaskId: "task-7" })] });
      throw refusal(409, { error: "This finding was changed in the meantime." });
    });
    saveReview({ ...base, findings: [reviewFinding()] });
    await open();
    await page.sees("A refund can be sent twice");
    page.button("Not a problem").focus();
    await page.press("Not a problem");

    await page.sees("Task made.");
    expect(part("Fix before you ship").textContent).toContain("This changed somewhere else.");
    expect(page.has("button", "Fix it")).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(page.link("Open the task")));
  });
});

describe("handled findings", () => {
  it("folds them away, says who ruled one out and why, and brings one back with the keyboard on it", async () => {
    saveReview({
      ...base,
      findings: [
        reviewFinding({
          status: "dismissed",
          rejectedBy: { ...TERRA, reason: "The payment service ignores repeats." },
        }),
        reviewFinding({ findingId: "task", title: "The price test never runs", status: "accepted", linkedTaskId: "t" }),
      ],
    });
    await open();
    await page.sees("2 handled findings");
    await page.sees("GPT-5.6 Terra checked this and ruled it out: The payment service ignores repeats.");

    const fold = page.container().querySelector("details")!;
    expect(fold.open).toBe(false);
    expect(headings()[1]).toBe("All handled");
    fold.open = true;
    page.button("Bring back").focus();
    await page.press("Bring back");

    await vi.waitFor(() => expect(document.activeElement).toBe(page.button("Fix it")));
    expect(part("Fix before you ship").textContent).toContain("A refund can be sent twice");
    expect(page.text()).toContain("1 handled finding");
  });
});

describe("a review that is not finished", () => {
  const running = {
    ...base,
    project: {
      ...byTwo.project,
      omittedFiles: [{ path: ".env", reason: "sensitive" as const }],
      filesSavedSince: ["src/refunds.ts"],
    },
    status: "running" as const,
    finishedAt: undefined,
  };

  it("says what each model is doing, and goes on by itself", async () => {
    saveReview({
      ...running,
      modelReceipts: [
        { role: "reads", ...OPUS, progress: "working" },
        { role: "checks", ...TERRA, progress: "waiting" },
      ],
    });
    await open();
    await page.sees("Claude Opus 5.6 is reading 1 file.");
    expect(page.text()).toContain("You can leave this page. The review goes on.");
    await vi.waitFor(() => expect(page.text()).toMatch(/GPT-5\.6 Terra.*Waiting for its turn/u));
    expect(page.has("button", "Review again")).toBe(false);

    saveReview({ ...base, ...byTwo, modelReceipts: readAndChecked, findings: [reviewFinding()] });
    await page.sees("2 files, read by Claude Opus 5.6 and GPT-5.6 Terra. 1 finding.");
  });

  it("can be stopped, keeps what was found, and hands the keyboard on", async () => {
    saveReview({
      ...running,
      modelReceipts: [readAndChecked[0]!, { role: "checks", ...TERRA, progress: "working" }],
      findings: [reviewFinding()],
    });
    await open();
    await page.sees("GPT-5.6 Terra is checking the findings.");
    expect(page.text()).not.toContain("A refund can be sent twice");
    page.button("Stop").focus();
    await page.press("Stop");

    await page.sees("This review was stopped.");
    expect(page.text()).toContain("A refund can be sent twice");
    expect(page.text()).toContain("1 changed file wasn't read");
    expect(page.text()).toContain("1 file was saved after this review started");
    await vi.waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
  });

  it("says why it failed, and tries again with the same models and limit", async () => {
    const detail = "The model provider needs you to sign in again. Check it in Settings › Models.";
    saveReview({
      ...running,
      status: "failed",
      error: detail,
      preflight: { ...base.preflight!, costBudgetUsd: 2.5 },
      modelReceipts: [
        { role: "reads", ...OPUS, progress: "failed", detail },
        { role: "checks", ...TERRA, progress: "waiting" },
      ],
    });
    await open();
    await page.sees(`Claude Opus 5.6 couldn't read the changes. ${detail}`);
    expect(page.text()).toContain("This review didn't finish.");
    expect(page.text().split(detail)).toHaveLength(2);
    expect(page.text()).not.toContain("Nothing found");
    expect(page.text()).not.toMatch(/wasn't read|was saved after/u);
    expect(page.link("Change the models or the limit").getAttribute("href")?.split("?")[0]).toBe(
      "/chat/projects/project-1",
    );
    await page.press("Try again");

    expect(gateway.started).toEqual([{ models: [OPUS, TERRA], costLimitUsd: 2.5 }]);
  });

  it("says that GoatCitadel stopped when that is why it failed", async () => {
    saveReview({
      ...running,
      status: "failed",
      error: "GoatCitadel stopped while this review was running.",
      modelReceipts: [{ role: "reads", ...OPUS, progress: "working" }],
    });
    await open();

    await page.sees("GoatCitadel stopped while this review was running.");
  });
});

describe("a review that can't be shown", () => {
  it("says so, and keeps the keyboard while it tries again", async () => {
    await open("review-404");
    await page.sees("This review can't be shown");
    let answer = () => {};
    reviewApi.fetchProjectReview.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve({ ...base, reviewRunId: "review-404" }))),
    );
    page.button("Try again").focus();
    await page.press("Try again");
    await page.sees("Reading the review…");
    expect(document.activeElement).toBe(page.button("Try again"));

    await act(async () => answer());
    await page.sees("Nothing found");
    await vi.waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
  });

  it("links the switch while reviews are turned off", async () => {
    gateway.switchedOn = false;
    await open();
    await page.sees("Code review is turned off on this installation.");

    expect(page.link("Turn it on in Settings › Advanced")).toBeDefined();
    expect(page.text()).not.toContain("This review can't be shown");
  });
});
