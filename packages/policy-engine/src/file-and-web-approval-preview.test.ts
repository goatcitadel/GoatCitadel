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

  it("records the note, the text to add, and whether the note is new", () => {
    const args = { note: "Projects/Garden.md", text: "Plant tulips\nsecret-value" };
    expect(preview("obsidian.append", args)).toEqual({
      reviewKind: "content.operation",
      path: "Projects/Garden.md",
      textToAdd: "Plant tulips\n[redacted]",
      summary: "Add this text to the end of the note “Projects/Garden” in your Obsidian vault.",
    });
    expect(preview("obsidian.append", { ...args, createsNote: true })?.summary).toBe(
      "Make the note “Projects/Garden” in your Obsidian vault with this text.",
    );
    expect(preview("obsidian.append", { note: "Projects/Garden.md" })).toBeUndefined();
  });

  it("shows the whole text for a note however long it is, because one click approves it", () => {
    const text = `${"Plant the tulips. ".repeat(5_000)}The end`;
    const shown = preview("obsidian.append", { note: "Garden.md", text });
    expect(shown?.textToAdd).toBe(text);
    expect(shown).not.toHaveProperty("contentOmitted");
    expect(shown?.summary).toBe("Add this text to the end of the note “Garden” in your Obsidian vault.");
  });

  it("shows characters in a note's text or name that nobody could see", () => {
    const hidden = "\u{e0049}\u{e0067}";
    expect(preview("obsidian.append", { note: "Garden.md", text: `Plant the tulips.${hidden}\u202eon` })).toMatchObject(
      {
        textToAdd: "Plant the tulips.[U+E0049][U+E0067][U+202E]on",
        summary:
          "Add this text to the end of the note “Garden” in your Obsidian vault. Characters that can't be seen are shown by their codes, such as [U+200B].",
      },
    );
    expect(preview("obsidian.append", { note: "Gar\u200bden.md", text: "Peas", createsNote: true })).toMatchObject({
      path: "Gar[U+200B]den.md",
      textToAdd: "Peas",
      summary:
        "Make the note “Gar[U+200B]den” in your Obsidian vault with this text. Characters that can't be seen are shown by their codes, such as [U+200B].",
    });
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
