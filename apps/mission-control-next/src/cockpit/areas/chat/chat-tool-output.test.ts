import { describe, expect, it } from "vitest";
import { hasHiddenValues, readToolOutput } from "./chat-tool-output";

describe("a tool's stored output", () => {
  it("of a command is what the command wrote, and its errors apart from that", () => {
    const record = { command: "npm test", exitCode: 1, stdout: "12 passed\n1 failed\n", stderr: "price.test.ts\n" };
    for (const tool of ["shell.exec", "shell.background_output", "tests.run", "lint.run", "build.run"]) {
      expect(readToolOutput(tool, JSON.stringify(record))).toEqual([
        { text: "12 passed\n1 failed\n" },
        { label: "Errors and warnings", text: "price.test.ts\n" },
      ]);
    }
  });

  it("has only what is there when a command wrote to one of the two", () => {
    expect(readToolOutput("shell.exec", JSON.stringify({ stdout: "done", stderr: "" }))).toEqual([{ text: "done" }]);
    expect(readToolOutput("shell.exec", JSON.stringify({ stdout: "", stderr: "no such file" }))).toEqual([
      { label: "Errors and warnings", text: "no such file" },
    ]);
  });

  it("of a file that was read is the file's own text, whatever it looks like", () => {
    for (const text of ["# Notes\n\n- one\n", '{\n  "stdout": "a file, not a command"\n}\n', '"quoted"\n']) {
      const record = { path: "D:\\work\\notes.md", bytes: 12, content: text, sha256: "ab" };
      for (const tool of ["fs.read", "file.read_range"]) {
        expect(readToolOutput(tool, JSON.stringify(record, null, 2))).toEqual([{ text }]);
      }
    }
  });

  it("of a diff is the diff, unless its end was cut off, which only the stored record says", () => {
    const diffSnippet = "diff --git a/a.ts b/a.ts\n-old\n+new\n";
    const whole = JSON.stringify({ staged: false, diffSnippet, truncated: false, cwd: "D:\\work" });
    const cut = JSON.stringify({ staged: false, diffSnippet, truncated: true, cwd: "D:\\work" });
    expect(readToolOutput("git.diff", whole)).toEqual([{ text: diffSnippet }]);
    expect(readToolOutput("git.diff", cut)).toEqual([{ text: cut }]);
  });

  it("of a file or a diff without such a text is the record as it was stored", () => {
    for (const content of ['{"path": "a.png", "content": "", "binary": true}', '{"content": 7}', "not a record"]) {
      for (const tool of ["fs.read", "file.read_range", "git.diff"]) {
        expect(readToolOutput(tool, content)).toEqual([{ text: content }]);
      }
    }
  });

  it("of anything else is the text as it was stored, whatever it looks like", () => {
    for (const content of [
      "# Notes\n\n- one",
      "<p>Hello</p>",
      "{ not a record",
      "42",
      '"quoted"',
      "",
      '{"id": 1234567890123456789, "price": 1.10, "next": null, "tags": [], "more": {}}',
      '[{"id": 1}, {"id": 2}]',
      '{"stdout": "compiling", "result": "FAILED"}',
    ]) {
      expect(readToolOutput("http.get", content)).toEqual([{ text: content }]);
    }
  });

  it("of a command that stored no such record is the text as it was stored", () => {
    const deep = `${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`;
    for (const content of ["done", "{ not a record", "null", "42", '{"pid": 7}', deep]) {
      expect(readToolOutput("shell.exec", content)).toEqual([{ text: content }]);
    }
  });

  it("has hidden values when one of the marks is in the text", () => {
    for (const text of ["key: [REDACTED]", "a [REDACTED_ENV:NPM_TOKEN] b", "https://a.example/?key=%5BREDACTED%5D"]) {
      expect(hasHiddenValues([{ text: "12 passed" }, { label: "Errors and warnings", text }])).toBe(true);
    }
    expect(hasHiddenValues([{ text: "nothing was redacted here" }, { text: "" }])).toBe(false);
  });
});
