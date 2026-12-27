import { expect, it, vi } from "vitest";
import { ErrandResearch, errandQueryKey } from "./errand-research.js";

it("expires successful results, isolates errands, and never caches errors or empty results", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const run = new ErrandResearch("compare", true);
    const signal = new AbortController().signal;
    const search = vi
      .fn()
      .mockRejectedValueOnce(new Error("blocked"))
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValue({ results: [{ url: "https://example.org", title: "Box", snippet: "" }] });
    await expect(run.search("box", signal, search)).rejects.toThrow("blocked");
    await run.search("box", signal, search);
    await run.search("box", signal, search);
    await run.search("box", signal, search);
    expect(run.searches).toBe(3);
    await expect(run.search("box", AbortSignal.abort(), search)).rejects.toThrow();
    await new ErrandResearch("compare", true).search("box", signal, search);
    clock.mockReturnValue(121000);
    await run.search("box", signal, search);
    expect(search).toHaveBeenCalledTimes(5);
  } finally {
    clock.mockRestore();
  }
});

it("preserves search operators, exact phrases and URL paths", () => {
  for (const query of ['"a  b"', "red OR blue", "site:shop.example/Box", "box -used"])
    expect(errandQueryKey(query)).toBe(query);
});
