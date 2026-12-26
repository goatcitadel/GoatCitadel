import { beforeEach, expect, it, vi } from "vitest";
import { fetchUncheckedModelCalls, recordModelCallOutcome } from "./model-call-checks";

const request = vi.hoisted(() => vi.fn());
vi.mock("./client-core.js", () => ({ request }));

beforeEach(() => request.mockReset().mockResolvedValue({ items: [] }));

it("reads every call of a workspace that still needs checking, without a start or end date", async () => {
  await fetchUncheckedModelCalls("workspace/a");
  expect(request).toHaveBeenCalledWith("/api/v1/ops/workspaces/workspace%2Fa/model-usage?unreconciled=true&limit=200");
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
