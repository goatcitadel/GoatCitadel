import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { stripDeferredToolLoading } from "./llm-deferred-tool-loading.js";

const fn = (name: string, extra: Record<string, unknown> = {}) => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object", properties: {} } },
  ...extra,
});

function deferredRequest(): ChatCompletionRequest {
  return {
    providerId: "anthropic",
    tools: [
      fn("capabilities_search"),
      fn("fixture_loaded", { defer_loading: true }),
      fn("fixture_unloaded", { defer_loading: true }),
    ],
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
      },
      {
        role: "tool",
        tool_call_id: "search-1",
        content: [
          { type: "text", text: '{"discoveryOnly":true}' },
          { type: "tool_reference", tool_name: "fixture_loaded" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "image next" },
          { type: "image_url", image_url: { url: "x" } },
        ],
      },
    ],
  };
}

describe("stripDeferredToolLoading", () => {
  it("fallback request is stripped", () => {
    const original = deferredRequest();
    const snapshot = structuredClone(original);
    const stripped = stripDeferredToolLoading(original);
    const serialized = JSON.stringify(stripped);
    expect(serialized).not.toContain("defer_loading");
    expect(serialized).not.toContain("tool_reference");
    // A tool the model already loaded stays callable on the fallback; one it never loaded is dropped.
    expect(stripped.tools?.map((tool) => (tool.function as { name: string }).name)).toEqual([
      "capabilities_search",
      "fixture_loaded",
    ]);
    // A single remaining text block collapses back to the plain string the tool message had.
    expect(stripped.messages[2]!.content).toBe('{"discoveryOnly":true}');
    // Other array content is untouched, and the caller's request is never mutated.
    expect(stripped.messages[3]).toEqual(original.messages[3]);
    expect(original).toEqual(snapshot);
  });

  it("returns the same request when nothing is deferred", () => {
    const plain: ChatCompletionRequest = { messages: [{ role: "user", content: "hi" }], tools: [fn("a")] };
    expect(stripDeferredToolLoading(plain)).toBe(plain);
  });
});
