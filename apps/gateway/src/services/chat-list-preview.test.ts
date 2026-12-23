import { describe, expect, it } from "vitest";
import { chatListPreview } from "./chat-list-preview.js";
describe("conversation discovery preview", () => {
  it("redacts before truncation and excludes private/tool/markup bytes", () => {
    expect(chatListPreview("<think>private thought</think><tool_result>private tool</tool_result>Hello **world** [source](https://private.example/path)" )).toBe("Hello world source");
    expect(chatListPreview("Bearer preview-secret-abcdefghij" )).not.toContain("preview-secret");
    expect(chatListPreview("<analysis>private unfinished")).toBeUndefined();
    expect(chatListPreview("<!-- private -->")).toBeUndefined();
  });
  it("omits nested private content and keeps text after HTML comments", () => {
    expect(chatListPreview("A<!-- private --!>B")).toBe("AB");
    expect(chatListPreview("A<think>hidden<think>more</think>private</think>B")).toBe("AB");
    expect(chatListPreview("A<scr<script>hide</script>ipt")).not.toContain("<script");
    expect(chatListPreview("A<script>if(a<b) hide()</script>B")).toBe("AB");
    expect(chatListPreview("<p><think>one<div>private</div></think>visible")).toBe("visible");
    expect(chatListPreview("<textarea><think>private</think></textarea>visible")).toBe("visible");
    expect(chatListPreview("1 < 2")).toBe("1 < 2");
    expect(chatListPreview("if (a<b) and c")).toBe("if (a<b) and c");
    expect(chatListPreview("<div <think>private reasoning</think>>Hello")).toBe("Hello");
    expect(chatListPreview("<x<tool_result>private tool data</tool_result>>Hello")).toBe("Hello");
    expect(chatListPreview("visible <div <analysis>unfinished")).not.toContain("unfinished");
    expect(chatListPreview('<think title="</think>">private</think>Hello')).toBe("Hello");
  });
  it("bounds visible Unicode characters and handles empty and captured messages", () => {
    expect(Array.from(chatListPreview("😀".repeat(200))!)).toHaveLength(160);
    expect(chatListPreview("a".repeat(200))).toHaveLength(160);
    expect(chatListPreview("  ")).toBeUndefined();
    expect(chatListPreview(undefined)).toBeUndefined();
    expect(chatListPreview("header<workflow_evidence>private envelope")).toBe("Captured workflow for review");
  });
});
