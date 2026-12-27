// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ProjectChangesState } from "@goatcitadel/contracts";
import type { ProviderModelCatalogOption } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { ProjectReviewSection } from "./ProjectReviewSection";
import {
  OPUS,
  PROJECT,
  TERRA,
  catalog,
  clientApi,
  gateway,
  projectReview,
  refusal,
  reviewApi,
  reviewFinding,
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
vi.mock("@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog", async () => {
  const { catalog } = await import("./review.test-support");
  return { useProviderModelCatalog: () => catalog.current };
});

const page = setUpPage();
const editProject = vi.fn();
const open = (archived = false) =>
  page.open(
    <ProjectReviewSection project={PROJECT} folder="projects/shop" archived={archived} onEditProject={editProject} />,
    "/chat/projects/project-1",
  );
const inSection = () => document.activeElement?.closest("section")?.querySelector("h2")?.textContent;

describe("a project's code review section", () => {
  it("says how much changed, and has the model that Chat uses review it", async () => {
    await open();
    await page.sees("14 files changed since the last commit.");
    await page.sees("Claude Opus 5.6");
    expect(page.text()).toContain("Models read the changes and list what looks wrong. They can't edit anything.");
    expect(page.text()).toContain("a second checks the first one's findings and adds what it missed.");

    await page.press("Review changes");

    expect(gateway.started).toEqual([{ models: [OPUS] }]);
    await vi.waitFor(() => expect(window.location.pathname).toBe("/chat/projects/project-1/reviews/review-1"));
  });

  it("asks several models in the order they were picked, within an optional limit", async () => {
    await open();
    await page.sees("Claude Opus 5.6");

    await page.press("Add a model");
    // Another provider's model is offered first, and one that is not set up is not offered.
    expect(page.field("Provider").value).toBe("openai");
    expect([...page.field("Provider").querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "Anthropic",
      "OpenAI",
      "OpenRouter",
    ]);
    await page.press("Add model");
    await page.sees("GPT-5.6 Terra");
    await page.press("Remove Claude Opus 5.6");
    await page.press("Add a model");
    await page.type("Provider", "anthropic");
    await page.press("Add model");
    await page.type("Spending limit", "2.50");
    await page.press("Review changes");

    expect(gateway.started).toEqual([{ models: [TERRA, OPUS], costLimitUsd: 2.5 }]);
  });

  it("offers each model once, and names the provider when two chosen ones share a name", async () => {
    await open();
    await page.sees("Claude Opus 5.6");
    await page.press("Add a model");
    await page.type("Provider", "anthropic");
    expect([...page.field("Model").querySelectorAll("option")].map((option) => option.value)).toEqual([
      "claude-haiku-5-5",
    ]);
    await page.type("Provider", "openai");
    await page.press("Add model");
    await page.press("Add a model");
    await page.type("Provider", "router");
    await page.press("Add model");

    await page.sees("GPT-5.6 Terra (OpenAI)");
    await page.sees("GPT-5.6 Terra (OpenRouter)");
    expect(page.text()).not.toContain("Claude Opus 5.6 (Anthropic)");
    expect(page.text()).toContain("each one after it checks the findings so far");
  });

  it("keeps the keyboard where it was when a model goes or comes, and needs at least one", async () => {
    await open();
    await page.sees("Claude Opus 5.6");

    await page.press("Remove Claude Opus 5.6");
    expect(document.activeElement).toBe(page.button("Add a model"));
    expect(page.button("Review changes").disabled).toBe(true);
    await page.press("Add a model");
    expect(document.activeElement).toBe(page.field("Provider"));
    await page.press("Cancel");
    expect(document.activeElement).toBe(page.button("Add a model"));
  });

  it("keeps it there too when 'Add a model' isn't shown", async () => {
    catalog.current.providers[0]!.models = ["claude-opus-5-6", "model-2", "model-3", "model-4", "model-5", "model-6"];
    await open();
    await page.sees("Claude Opus 5.6");
    await page.press("Add a model");
    await page.press("Remove Claude Opus 5.6");
    expect(document.activeElement).toBe(page.field("Provider"));

    await page.press("Cancel");
    for (let chosen = 0; chosen < 6; chosen += 1) {
      await page.press("Add a model");
      await page.type("Provider", "anthropic");
      await page.press("Add model");
    }
    expect(page.has("button", "Add a model")).toBe(false);
    expect(document.activeElement).toBe(page.button("Remove model-6"));
  });

  it("says that there is no other model only once the provider has listed what it has", async () => {
    const local = { providerId: "local", label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", models: ["qwen"] };
    const reads: Array<() => void> = [];
    const loadModelsForProvider = vi.fn(() => new Promise<void>((resolve) => reads.push(resolve)));
    const provide = async (state: Partial<ProviderModelCatalogOption>) => {
      catalog.current = {
        ...catalog.current,
        config: { activeProviderId: "local", activeModel: "qwen" },
        providers: [{ ...local, ...state }],
        loadModelsForProvider,
      };
      await open();
    };
    const offered = () => [...page.field("Model").querySelectorAll("option")].map((option) => option.textContent);
    await provide({ modelProbeState: "not_checked" });
    await page.sees("Add a model");
    await page.press("Add a model");
    expect(offered()).toEqual(["Reading the models…"]);

    await provide({ modelProbeState: "fallback", modelProbeSource: "error_fallback" });
    await act(async () => reads[0]!());
    expect(offered()).toEqual(["Couldn't read the models"]);
    expect(page.text()).toContain("GoatCitadel couldn't read which models LM Studio has.");
    page.button("Try again").focus();
    await page.press("Try again");
    expect(loadModelsForProvider).toHaveBeenLastCalledWith("local", { force: true });
    expect(document.activeElement).toBe(page.button("Try again"));

    await provide({ modelProbeState: "ready", modelProbeSource: "live" });
    await act(async () => reads[1]!());
    expect(offered()).toEqual(["No other model"]);
    expect(page.text()).not.toContain("couldn't read");
    await vi.waitFor(() => expect(document.activeElement).toBe(page.field("Provider")));
  });

  it("asks again for a limit it can't read, and starts nothing", async () => {
    await open();
    await page.sees("Claude Opus 5.6");
    await page.type("Spending limit", "a little");
    await page.press("Review changes");

    expect(page.text()).toContain("Enter an amount such as 5 or 2.50, or leave it empty for no limit.");
    expect(document.activeElement).toBe(page.field("Spending limit"));
    expect(gateway.started).toEqual([]);
  });

  it("says why a review could not start right above the button, and lets the person try again", async () => {
    reviewApi.startProjectReview.mockRejectedValueOnce(new Error("The changes are longer than this model can read."));
    await open();
    await page.sees("Claude Opus 5.6");
    await page.press("Review changes");

    await page.sees("The changes are longer than this model can read.");
    expect(page.text()).toMatch(/longer than this model can read\.\s*Review changes/u);
    expect(window.location.pathname).toBe("/chat/projects/project-1");
    await page.press("Review changes");
    expect(gateway.started).toHaveLength(1);
  });

  it("takes a refusal back once other models are picked", async () => {
    reviewApi.startProjectReview.mockRejectedValueOnce(new Error("GoatCitadel can't run this model there."));
    await open();
    await page.sees("Claude Opus 5.6");
    await page.press("Review changes");
    await page.sees("GoatCitadel can't run this model there.");

    await page.press("Remove Claude Opus 5.6");

    expect(page.text()).not.toContain("GoatCitadel can't run this model there.");
  });

  it.each<[ProjectChangesState, string, string[]]>([
    ["no_folder", "This project has no folder yet.", ["Edit project"]],
    ["missing", "can't find this project's folder. Create it or put it back", ["Edit project", "Check again"]],
    ["outside", "outside the folders that GoatCitadel may read", ["Edit project", "Check again"]],
    ["not_git", "isn't a Git repository", ["Check again"]],
    ["no_commit", "has no commit to compare with yet", ["Check again"]],
    ["unchanged", "Nothing changed since the last commit.", ["Check again"]],
    ["too_many", "Too many files changed", ["Check again"]],
  ])("explains %s and offers a way forward", async (state, words, actions) => {
    gateway.changes = { projectId: PROJECT.projectId, state, changedFiles: 0 };
    await open();
    await page.sees(words);
    expect([...page.container().querySelectorAll("button")].map((button) => button.textContent)).toEqual(actions);

    if (actions.includes("Edit project")) {
      await page.press("Edit project");
      expect(editProject).toHaveBeenCalledOnce();
    }
    if (!actions.includes("Check again")) return;
    gateway.changes = { projectId: PROJECT.projectId, state: "ready", changedFiles: 1 };
    page.button("Check again").focus();
    await page.press("Check again");
    await page.sees("1 file changed since the last commit.");
    await vi.waitFor(() => expect(inSection()).toBe("Code review"));
  });

  it.each(["the settings say so", "only the Gateway's refusal says so"])(
    "links the switch while reviews are turned off, when %s",
    async (source) => {
      gateway.switchedOn = false;
      if (source !== "the settings say so") clientApi.fetchSettings.mockRejectedValue(new Error("Not now."));
      await open();
      await page.sees("Code review is turned off on this installation.");

      expect(page.link("Turn it on in Settings › Advanced").getAttribute("href")).toContain("#feature-switch-");
      expect(page.has("button", "")).toBe(false);
      expect(page.text()).not.toContain("Earlier reviews");
    },
  );

  it("says what the Gateway says when the changes can't be read, and keeps the keyboard while it reads them again", async () => {
    const advice = "GoatCitadel couldn't start Git. Install Git on the computer that runs GoatCitadel, then try again.";
    let answer = () => {};
    reviewApi.fetchProjectChanges
      .mockRejectedValueOnce(refusal(422, { error: advice }))
      .mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(gateway.changes))));
    await open();
    await page.sees(advice);
    page.button("Try again").focus();
    await page.press("Try again");
    await page.sees("Reading the project's changes…");
    expect(document.activeElement).toBe(page.button("Try again"));

    await act(async () => answer());
    await page.sees("14 files changed since the last commit.");
    expect(page.has("button", "Try again")).toBe(false);
    await vi.waitFor(() => expect(inSection()).toBe("Code review"));
  });

  it("points to Settings when no model is set up", async () => {
    catalog.current = { ...catalog.current, providers: [] };
    await open();

    await page.sees("No model is set up yet.");
    expect(page.link("Set one up in Settings › Models").getAttribute("href")).toContain("/settings/models");
    expect(page.has("button", "Review changes")).toBe(false);
  });

  it("starts no second review while one runs", async () => {
    gateway.reviews = [projectReview({ reviewRunId: "review-9", status: "running" })];
    await open();
    await page.sees("A review of this project is running.");

    expect(page.has("button", "Review changes")).toBe(false);
    expect(page.link("See how far it is").getAttribute("href")).toContain("/chat/projects/project-1/reviews/review-9");
    expect(page.text()).not.toContain("Earlier reviews");
  });

  it("only shows an archived project's earlier reviews", async () => {
    gateway.reviews = [projectReview()];
    await open(true);
    await page.sees("Earlier reviews");

    expect(page.text()).toContain("Restore this project to review its changes.");
    expect(page.has("button", "Review changes")).toBe(false);
    expect(reviewApi.fetchProjectChanges).not.toHaveBeenCalled();
  });

  it("still leads to the review that runs in a project that was archived meanwhile", async () => {
    gateway.reviews = [projectReview({ reviewRunId: "review-9", status: "running" })];
    await open(true);
    await page.sees("A review of this project is running.");

    expect(page.link("See how far it is").getAttribute("href")).toContain("/chat/projects/project-1/reviews/review-9");
  });
});

describe("earlier reviews", () => {
  it("lists how many files each one read and what it still needs, newest first, and links it", async () => {
    gateway.reviews = [
      projectReview({
        reviewRunId: "review-3",
        findings: [reviewFinding(), reviewFinding({ findingId: "finding-2" })],
      }),
      projectReview({ reviewRunId: "review-2", findings: [reviewFinding({ status: "accepted" })] }),
      projectReview({
        reviewRunId: "review-1",
        changedFiles: [".env", "a.ts"],
        project: { ...projectReview().project!, omittedFiles: [{ path: ".env", reason: "sensitive" }] },
      }),
      projectReview({
        reviewRunId: "review-0",
        changedFiles: ["long.ts", "a.ts"],
        project: { ...projectReview().project!, omittedFiles: [{ path: "long.ts", reason: "too_large" }] },
      }),
    ];
    await open();
    await page.sees("Earlier reviews");

    const rows = [...page.container().querySelectorAll("li a")];
    expect(rows.map((row) => row.getAttribute("href")?.split("?")[0])).toEqual([
      "/chat/projects/project-1/reviews/review-3",
      "/chat/projects/project-1/reviews/review-2",
      "/chat/projects/project-1/reviews/review-1",
      "/chat/projects/project-1/reviews/review-0",
    ]);
    expect(rows[0]!.textContent).toMatch(/^2 files.*2 findings to look at$/u);
    expect(rows[1]!.textContent).toMatch(/All handled$/u);
    expect(rows[2]!.textContent).toMatch(/^1 file\b.*Nothing found$/u);
    expect(rows[3]!.textContent).toMatch(/^1 file\b.*Nothing found · 1 file not read$/u);
  });

  it("shows the latest five until all are asked for", async () => {
    gateway.reviews = Array.from({ length: 7 }, (_, at) => projectReview({ reviewRunId: `review-${at}` }));
    await open();
    await page.sees("Showing the latest 5 of 7 recent reviews.");
    await page.press("Show all 7");
    expect(page.text()).toContain("Showing all 7 recent reviews.");

    expect(page.container().querySelectorAll("li a")).toHaveLength(7);
  });
});
