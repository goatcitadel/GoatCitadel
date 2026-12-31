import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeRequest, ToolInvokeResult } from "@goatcitadel/contracts";
import { createErrandWebSearch, ERRAND_WEB_SEARCH_MAX_RESULTS, readErrandSearchResults } from "./errand-web-search.js";

const executed = (result: Record<string, unknown>): ToolInvokeResult => ({
  outcome: "executed",
  policyReason: "allowed",
  auditEventId: "audit-1",
  result,
});

describe("errand web search", () => {
  it("runs the governed browser.search tool for the errand's session", async () => {
    const invokeTool = vi.fn(async (_request: ToolInvokeRequest) =>
      executed({
        engine: "firecrawl",
        results: [{ title: "Booster box", url: "https://shop.example/box", snippet: "In stock" }],
      }),
    );
    const signal = new AbortController().signal;
    const search = createErrandWebSearch(invokeTool);
    await expect(search({ query: "booster box", sessionId: "sess-1", workspaceId: "ws-1", signal })).resolves.toEqual({
      engine: "firecrawl",
      results: [{ title: "Booster box", url: "https://shop.example/box", snippet: "In stock" }],
    });
    expect(invokeTool).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "browser.search",
        args: { query: "booster box", maxResults: ERRAND_WEB_SEARCH_MAX_RESULTS },
        agentId: "assistant",
        sessionId: "sess-1",
        workspaceId: "ws-1",
        signal,
      }),
    );
    // Never a turn binding: the errand's search must not join the backgrounded Chat turn's tool runs.
    expect(invokeTool.mock.calls[0]![0]).not.toHaveProperty("turnId");
  });

  it("searches under the tool limits of the agent that started the errand", async () => {
    const invokeTool = vi.fn(async (_request: ToolInvokeRequest) => executed({ results: [] }));
    const agentCeiling = { version: 1 as const, layers: [{ source: "agent:qa@5", deny: ["browser.search"] }] };
    const signal = new AbortController().signal;
    await createErrandWebSearch(invokeTool)({ query: "x", sessionId: "s", signal, agentCeiling });
    await createErrandWebSearch(invokeTool)({ query: "x", sessionId: "s", signal });
    expect(invokeTool.mock.calls[0]![0].policyContext).toEqual({ agentCeiling });
    expect(invokeTool.mock.calls[1]![0]).not.toHaveProperty("policyContext");
  });

  it("keeps weak results in the engine's order and passes on what the search said about them", async () => {
    const results = [
      { title: "Popular today", url: "https://portal.example/news", snippet: "" },
      { title: "Free games", url: "https://portal.example/games", snippet: "" },
    ];
    const message = "None of these results clearly matches the search words.";
    const search = createErrandWebSearch(async () => executed({ engine: "bing", results, message }));

    await expect(
      search({ query: "brass desk lamp", sessionId: "s", signal: new AbortController().signal }),
    ).resolves.toEqual({ engine: "bing", results, note: message });
    expect(readErrandSearchResults({ results: [], message })).toEqual({ results: [] });
  });

  it("reports a blocked or approval-held search as a failure", async () => {
    const blocked = createErrandWebSearch(async () => ({
      outcome: "blocked",
      policyReason: "denied",
      auditEventId: "audit-2",
    }));
    await expect(blocked({ query: "x", sessionId: "s", signal: new AbortController().signal })).rejects.toThrow(
      "blocked by tool policy",
    );
    const held = createErrandWebSearch(async () => ({
      outcome: "approval_required",
      policyReason: "ask",
      auditEventId: "audit-3",
    }));
    await expect(held({ query: "x", sessionId: "s", signal: new AbortController().signal })).rejects.toThrow(
      "needs an approval",
    );
  });

  it("keeps only web addresses, caps the list and trims snippets", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ title: `R${i}`, url: `https://r${i}.example/` }));
    const read = readErrandSearchResults({
      results: [
        { title: "Bad", url: "javascript:alert(1)" },
        { title: "Embedded", url: "data:text/plain,hidden" },
        { title: "Legacy", url: "vbscript:msgbox(1)" },
        { url: "https://untitled.example/", description: "d".repeat(500) },
        null,
        ...many,
      ],
    });
    expect(read.results).toHaveLength(ERRAND_WEB_SEARCH_MAX_RESULTS);
    expect(read.results[0]).toEqual({
      title: "https://untitled.example/",
      url: "https://untitled.example/",
      snippet: "d".repeat(240),
    });
    for (const result of read.results) expect(["http:", "https:"]).toContain(new URL(result.url).protocol);
    expect(readErrandSearchResults(undefined)).toEqual({ results: [] });
  });
});
