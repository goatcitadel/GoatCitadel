import { beforeEach, expect, it, vi } from "vitest";
import { fetchUncheckedModelCallCount, fetchUncheckedModelCalls, recordModelCallOutcome } from "./model-call-checks";

const request = vi.hoisted(() => vi.fn());
vi.mock("./client-core.js", () => ({ request }));

beforeEach(() => request.mockReset().mockResolvedValue({ items: [] }));

const path = "/api/v1/ops/workspaces/workspace%2Fa/model-usage?unreconciled=true";

it("reads the calls of a workspace that still need checking part by part, without a start or end date", async () => {
  await fetchUncheckedModelCalls("workspace/a");
  expect(request).toHaveBeenLastCalledWith(`${path}&limit=50`);
  await fetchUncheckedModelCalls("workspace/a", "older+than/this");
  expect(request).toHaveBeenLastCalledWith(`${path}&limit=50&cursor=older%2Bthan%2Fthis`);
});

it("counts all of them with the smallest read", async () => {
  request.mockResolvedValue({ items: [{}], summary: { uncertainDispatchCount: 73 } });
  expect(await fetchUncheckedModelCallCount("workspace/a")).toBe(73);
  expect(request).toHaveBeenCalledExactlyOnceWith(`${path}&limit=1`);
});

it("records what became of one call, with the note", async () => {
  await recordModelCallOutcome("workspace/a", "event/1", {
    reconciliation: "confirmed_not_dispatched",
    evidence: "Nothing on the provider's usage page.",
  });
  const [path, init] = request.mock.calls[0]!;
  expect(path).toBe("/api/v1/ops/workspaces/workspace%2Fa/model-usage/event%2F1/reconcile");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({
    reconciliation: "confirmed_not_dispatched",
    evidence: "Nothing on the provider's usage page.",
  });
});
