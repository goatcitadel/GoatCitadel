import { describe, expect, it } from "vitest";
import { fileAndWebApprovalPreview } from "./file-and-web-approval-preview.js";

const redact = (value: string) => value.replaceAll("secret-value", "[redacted]");
const preview = (toolName: string, args: Record<string, unknown>) => fileAndWebApprovalPreview(toolName, args, redact);

describe("file and web approval preview", () => {
  it("records the text a file write would save, with secrets hidden", () => {
    expect(preview("fs.write", { path: "notes.txt", content: "hello secret-value" })).toEqual({
      reviewKind: "content.operation",
      path: "notes.txt",
      newContent: "hello [redacted]",
      summary: "Write 18 bytes to notes.txt.",
    });
  });

  it("says a file is emptied rather than showing nothing", () => {
    expect(preview("fs.write", { path: "notes.txt", content: "" })).toMatchObject({
      summary: "Write 0 bytes to notes.txt. This leaves the file empty.",
    });
    // The tool writes an empty file when the content is missing.
    expect(preview("fs.write", { path: "notes.txt" })).toMatchObject({
      summary: "Write 0 bytes to notes.txt. This leaves the file empty.",
    });
  });

  it("records both sides of a patch and of a move", () => {
    expect(preview("fs.patch", { path: "a.ts", oldText: "one", newText: "" })).toMatchObject({
      path: "a.ts",
      textToReplace: "one",
      summary: "Replace one passage in a.ts with nothing.",
    });
    expect(preview("fs.move", { from: "a.txt", to: "b.txt" })).toMatchObject({ fromPath: "a.txt", path: "b.txt" });
  });

  it("records the body of a web post", () => {
    expect(preview("http.post", { url: "https://example.com/x", body: { key: "secret-value" } })).toMatchObject({
      target: "https://example.com/x",
      requestBody: '{\n  "key": "[redacted]"\n}',
    });
  });

  it("hides a credential field by its name, even when the name has a space", () => {
    const body = { "api key": "rosebud", note: "hello" };
    const shown = String(preview("http.post", { url: "https://example.com/x", body })?.requestBody);
    expect(shown).not.toContain("rosebud");
    expect(shown).toContain('"note": "hello"');
    expect(body["api key"]).toBe("rosebud");
  });

  it("shows the empty object that a post without a body sends", () => {
    expect(preview("http.post", { url: "https://example.com/x" })).toMatchObject({ requestBody: "{}" });
  });

  it("names the size instead of cutting content that is too long to read", () => {
    const long = preview("fs.write", { path: "big.txt", content: "x".repeat(20_000) });
    expect(long).not.toHaveProperty("newContent");
    expect(long?.contentOmitted).toBe(true);
    expect(long?.summary).toBe("Write 20,000 bytes to big.txt. The text is too long to show here.");
  });

  it("leaves other tools and malformed requests to the plain preview", () => {
    expect(preview("fs.read", { path: "notes.txt" })).toBeUndefined();
    expect(preview("fs.write", { content: "x" })).toBeUndefined();
    expect(preview("fs.move", { to: "b.txt" })).toBeUndefined();
  });
});
