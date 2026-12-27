import { describe, expect, it } from "vitest";
import { projectToolArgsForEvidence, projectToolResultForEvidence } from "./tool-evidence.js";

describe("what records keep of an Obsidian call", () => {
  it("names the notes and keeps counts, never the words looked for or what a note says", () => {
    expect(projectToolArgsForEvidence("obsidian.search", { query: "my divorce", limit: 5 })).toEqual({ limit: 5 });
    expect(projectToolArgsForEvidence("obsidian.read", { note: "Journal/Today.md" })).toEqual({
      note: "Journal/Today.md",
    });
    expect(
      projectToolArgsForEvidence("obsidian.append", {
        note: "Journal/Today.md",
        text: "I slept badly.",
        createsNote: true,
        vault: "D:\\Notes",
      }),
    ).toEqual({ note: "Journal/Today.md", createsNote: true });

    expect(
      projectToolResultForEvidence("obsidian.search", {
        results: [{ note: "Journal/Today.md", title: "Today", excerpt: "I slept badly.", modifiedAt: "2026-12-25" }],
        totalMatches: 3,
        notesSearched: 40,
        notice: "Untrusted.",
      }),
    ).toEqual({ notes: ["Journal/Today.md"], totalMatches: 3, notesSearched: 40 });
    expect(
      projectToolResultForEvidence("obsidian.read", {
        note: "Journal/Today.md",
        title: "Today",
        text: "I slept badly.",
        truncated: false,
      }),
    ).toEqual({ note: "Journal/Today.md", truncated: false });
    expect(
      projectToolResultForEvidence("obsidian.append", { note: "Journal/Today.md", created: false, alreadyAdded: true }),
    ).toEqual({ note: "Journal/Today.md", created: false, alreadyAdded: true });
  });

  it("still leaves out managed file content, and keeps other tools' records whole", () => {
    expect(projectToolArgsForEvidence("project.files.save", { path: "a.md", content: "secret" })).toEqual({
      path: "a.md",
    });
    expect(projectToolResultForEvidence("project.files.read", { path: "a.md", content: "secret" })).toEqual({
      path: "a.md",
    });
    const record = { query: "beans", results: [{ text: "Beans" }] };
    expect(projectToolArgsForEvidence("docs.search", record)).toBe(record);
    expect(projectToolResultForEvidence("docs.search", record)).toBe(record);
  });
});
