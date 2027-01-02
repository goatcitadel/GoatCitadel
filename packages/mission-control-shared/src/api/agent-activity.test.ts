import { afterEach, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("./client-core.js", () => ({ request }));

import { fetchAgentActivity, fetchAgentRun, rateAgentRun } from "./agent-activity.js";

afterEach(() => request.mockClear());

it("sends only the filters that are set", async () => {
  await fetchAgentActivity("home", { agentId: "a b", model: "", tests: false }, { after: "x|turn:1" });
  expect(request).toHaveBeenCalledWith("/api/v1/agent-activity?workspaceId=home&after=x%7Cturn%3A1&agentId=a+b", {
    signal: undefined,
  });
});

it("opens and rates a run without a colon in the address, which the Gateway would refuse", async () => {
  await fetchAgentRun("home", "turn:one");
  await rateAgentRun("home", "step:two", { rating: "helpful" });
  expect(request.mock.calls).toEqual([
    ["/api/v1/agent-activity/turn/one?workspaceId=home", { signal: undefined }],
    ["/api/v1/agent-activity/step/two/rating?workspaceId=home", { method: "PUT", body: '{"rating":"helpful"}' }],
  ]);
});
