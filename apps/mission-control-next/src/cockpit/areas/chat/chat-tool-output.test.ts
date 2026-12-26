import { describe, expect, it } from "vitest";
import { readToolOutput } from "./chat-tool-output";

const text = (value: unknown) => readToolOutput(JSON.stringify(value))[0]?.text;

describe("a tool's stored output, as text to read", () => {
  it("shows what a command wrote, and its errors apart from that", () => {
    const record = { command: "npm test", exitCode: 1, stdout: "12 passed\n1 failed\n", stderr: "price.test.ts\n" };
    expect(readToolOutput(JSON.stringify(record))).toEqual([
      { text: "12 passed\n1 failed\n" },
      { label: "Errors and warnings", text: "price.test.ts\n" },
    ]);
  });

  it("shows only what is there when a command wrote to one of the two", () => {
    expect(readToolOutput(JSON.stringify({ stdout: "done", stderr: "" }))).toEqual([{ text: "done" }]);
    expect(readToolOutput(JSON.stringify({ stdout: "", stderr: "no such file" }))).toEqual([
      { label: "Errors and warnings", text: "no such file" },
    ]);
  });

  it("leaves a page or a file as it is", () => {
    for (const content of ["# Notes\n\n- one", "<p>Hello</p>", "{ not a record", "42", '"quoted"', ""]) {
      expect(readToolOutput(content)).toEqual([{ text: content }]);
    }
  });

  it("writes any other record line by line, with longer text in a block of its own", () => {
    expect(text({ path: "a.md", content: "one\ntwo", size: 7, draft: false, author: null })).toBe(
      ["path: a.md", "content:", "  one", "  two", "size: 7", "draft: false", "author: none"].join("\n"),
    );
    expect(
      text({ results: [{ title: "Tide", url: "https://a.example" }, { title: "Reef" }], tags: [], more: {} }),
    ).toBe(
      ["results:", "  - title: Tide", "    url: https://a.example", "  - title: Reef", "tags: none", "more: none"].join(
        "\n",
      ),
    );
    expect(text(["one", "two\nlines"])).toBe(["- one", "- two", "  lines"].join("\n"));
  });

  it("keeps everything that is nested deeply, on one line", () => {
    const nest = (levels: number): unknown => (levels ? { in: nest(levels - 1) } : { last: [1, "two"] });
    const lines = text(nest(10))!.split("\n");
    expect(lines).toHaveLength(8);
    expect(lines.at(-1)?.trim()).toBe('in: {"in":{"in":{"last":[1,"two"]}}}');
  });

  it("copes with a record nested without end", () => {
    const deep = `${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`;
    expect(readToolOutput(deep)[0]?.text).toContain("a:");
    expect(readToolOutput(deep)).toHaveLength(1);
  });
});
