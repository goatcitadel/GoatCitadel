import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeProjectReviewFinding,
  fetchProjectChanges,
  fetchProjectReview,
  fetchProjectReviews,
  startProjectReview,
  stopProjectReview,
} from "./project-code-reviews";

const apiMocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("./client-core.js", () => ({ request: apiMocks.request }));

const project = { projectId: "project/1", workspaceId: "shop team", citadelId: "home" };
const SCOPE = "?workspaceId=shop+team&citadelId=home";
const PROJECT = "/api/v1/review/projects/project%2F1";
const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

beforeEach(() => {
  apiMocks.request.mockReset();
  apiMocks.request.mockResolvedValue({});
});

describe("project code review api", () => {
  it("reads the changes and reviews of a project in its workspace and Citadel", async () => {
    const { signal } = new AbortController();
    await fetchProjectChanges(project, signal);
    await fetchProjectReviews(project, signal);
    await fetchProjectReview(project, "review 7", signal);

    expect(apiMocks.request.mock.calls).toEqual([
      [`${PROJECT}/changes${SCOPE}`, { signal }],
      [`${PROJECT}/runs${SCOPE}`, { signal }],
      [`${PROJECT}/runs/review%207${SCOPE}`, { signal }],
    ]);
  });

  it("sends no scope that the project does not have", async () => {
    await fetchProjectReviews({ projectId: "p1" });
    expect(apiMocks.request.mock.calls[0]?.[0]).toBe("/api/v1/review/projects/p1/runs");
  });

  it("starts and stops a review", async () => {
    const models = [{ providerId: "anthropic", model: "claude-opus-5-6" }];
    await startProjectReview(project, { models, costLimitUsd: 2.5 });
    await stopProjectReview(project, "review-7");

    expect(apiMocks.request.mock.calls).toEqual([
      [`${PROJECT}/runs${SCOPE}`, post({ models, costLimitUsd: 2.5 })],
      [`${PROJECT}/runs/review-7/stop${SCOPE}`, post({})],
    ]);
  });

  it("names a change to a finding in the address and sends the rest of it", async () => {
    await changeProjectReviewFinding(project, "review-7", "finding 1", { kind: "dismiss" });
    await changeProjectReviewFinding(project, "review-7", "finding 1", { kind: "request-fix", sessionId: "s1" });
    await changeProjectReviewFinding(project, "review-7", "finding 1", {
      kind: "close",
      followUpReviewRunId: "review-8",
    });
    await changeProjectReviewFinding(project, "review-7", "finding 1", {
      kind: "close",
      followUpReviewRunId: undefined,
    });

    const finding = `${PROJECT}/runs/review-7/findings/finding%201`;
    expect(apiMocks.request.mock.calls).toEqual([
      [`${finding}/dismiss${SCOPE}`, post({})],
      [`${finding}/request-fix${SCOPE}`, post({ sessionId: "s1" })],
      [`${finding}/close${SCOPE}`, post({ followUpReviewRunId: "review-8" })],
      [`${finding}/close${SCOPE}`, post({})],
    ]);
  });
});
