import { beforeEach, describe, expect, it, vi } from "vitest";
import { deleteModelComparison, listModelComparisons } from "./model-comparisons";

const request = vi.hoisted(() => vi.fn());
vi.mock("./client-core.js", () => ({ request }));

describe("model comparison requests", () => {
  beforeEach(() => request.mockReset());

  it("lists every pack's comparisons, or one pack's", async () => {
    await listModelComparisons(500);
    expect(request).toHaveBeenLastCalledWith("/api/v1/model-comparisons?limit=200");
    await listModelComparisons(20, "pack/one two");
    expect(request).toHaveBeenLastCalledWith("/api/v1/model-comparisons?limit=20&packId=pack%2Fone%20two");
  });

  it("deletes one", async () => {
    await deleteModelComparison("cmp/1");
    expect(request).toHaveBeenLastCalledWith("/api/v1/model-comparisons/cmp%2F1", { method: "DELETE" });
  });
});
