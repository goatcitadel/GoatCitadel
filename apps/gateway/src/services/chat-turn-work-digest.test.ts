import { describe, expect, it } from "vitest";
import { buildTurnWorkDigest } from "./chat-turn-work-digest.js";

const toolCall = (id: string, name: string, args: string) => ({
  role: "assistant" as const,
  content: "",
  tool_calls: [{ id, type: "function" as const, function: { name, arguments: args } }],
});

describe("chat turn work digest", () => {
  it("keeps the conversation and every tool result in order, and leaves out system text", () => {
    const digest = buildTurnWorkDigest(
      [
        { role: "system", content: "Hidden instructions" },
        { role: "user", content: "Tell me about the coast." },
        { role: "assistant", content: "It is five miles away." },
        { role: "user", content: [{ type: "text", text: "Now do the same for the hills." }] },
        toolCall("a", "memory_search", '{"query":"hills"}'),
        { role: "tool", tool_call_id: "a", content: "The hills are north." },
      ],
      10_000,
    );
    expect(digest).not.toContain("Hidden instructions");
    const order = [
      "about the coast",
      "five miles",
      "same for the hills",
      'Tool call 1: memory_search({"query":"hills"})',
      "Tool result 1: The hills are north.",
    ];
    const positions = order.map((text) => digest.indexOf(text));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
  });

  it("shortens only the long entries when it has to fit", () => {
    const digest = buildTurnWorkDigest(
      [
        { role: "user", content: "Short question." },
        toolCall("a", "memory_search", "{}"),
        toolCall("b", "memory_search", "{}"),
        { role: "tool", tool_call_id: "a", content: `first ${"x".repeat(5_000)}` },
        { role: "tool", tool_call_id: "b", content: `second ${"y".repeat(5_000)}` },
      ],
      2_000,
    );
    expect(digest.length).toBeLessThanOrEqual(2_000);
    expect(digest).toContain("Short question.");
    expect(digest).toContain("Tool result 1: first x");
    expect(digest).toContain("Tool result 2: second y");
    expect(digest).toContain("[shortened]");
  });

  it("still links results to calls when long ids and little room meet", () => {
    const ids = ["call_1234567890abcdefghijklmn", "call_0987654321abcdefghijklmn"];
    const digest = buildTurnWorkDigest(
      [
        ...ids.map((id) => toolCall(id, "memory_search", `{"query":"${"q".repeat(500)}"}`)),
        ...[...ids].reverse().map((id) => ({ role: "tool" as const, tool_call_id: id, content: "r".repeat(500) })),
      ],
      120,
    );
    expect(digest.length).toBeLessThanOrEqual(120);
    expect(digest.split("\n").map((line) => line.slice(0, line.indexOf(":")))).toEqual([
      "Tool call 1",
      "Tool call 2",
      "Tool result 2",
      "Tool result 1",
    ]);
  });

  it("links a result to the latest call when a provider reuses an id", () => {
    const step = (content: string) => [
      toolCall("call_0", "memory_search", "{}"),
      { role: "tool" as const, tool_call_id: "call_0", content },
    ];
    const digest = buildTurnWorkDigest([...step("north"), ...step("south")], 1_000);
    expect(digest).toContain("Tool result 1: north");
    expect(digest).toContain("Tool result 2: south");
  });

  it("keeps a little of every entry when there is almost no room", () => {
    const digest = buildTurnWorkDigest(
      Array.from({ length: 20 }, (_, index) => ({
        role: "user" as const,
        content: `${index} ${"z".repeat(500)}`,
      })),
      200,
    );
    expect(digest.length).toBeLessThanOrEqual(200);
    const lines = digest.split("\n");
    expect(lines).toHaveLength(20);
    for (const [index, line] of lines.entries()) expect(line.startsWith(`User: ${index} `)).toBe(true);
  });
});
