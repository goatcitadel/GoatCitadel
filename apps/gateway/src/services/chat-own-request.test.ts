import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hasRepositoryReviewIntent } from "./chat-agent-budget.js";
import { readOwnRequest } from "./chat-own-request.js";
import { detectSustainedCodingIntent } from "./chat-turn-execution-profile.js";

// The document from the report: it names tests, fixes, reviews and code files on every page.
const DOCUMENT = fs.readFileSync(path.resolve(import.meta.dirname, "../../../../AGENTS.md"), "utf8").trim();
const QUESTIONS = [
  "Using only the document above, and quoting the line that supports each answer:",
  "1. What owns memory lifecycle behavior for operators?",
  "2. What port does the gateway use by default?",
].join("\n");

describe("the request around a pasted document", () => {
  it.each([
    ["questions after it", `${DOCUMENT}\n\n${QUESTIONS}`],
    ["questions after it, with Windows line ends", `${DOCUMENT}\n\n${QUESTIONS}`.replace(/\r?\n/gu, "\r\n")],
    ["questions right after its last line", `${DOCUMENT}\n${QUESTIONS}`],
    ["a question before it", `What does the document below say about approvals?\n\n${DOCUMENT}`],
    ["a plain question after it", `${DOCUMENT}\n\nWhich ports does it mention?`],
  ])("is not a coding task or repository review with %s", (_name, content) => {
    expect(detectSustainedCodingIntent(content)).toBe(false);
    expect(hasRepositoryReviewIntent(content)).toBe(false);
  });

  it.each([
    ["before", `Implement sorter.ts from the spec below and run the tests.\n\n${DOCUMENT}`],
    ["after", `${DOCUMENT}\n\nFix the bug in parser.ts that breaks the rules above, then run the tests.`],
  ])("is still a coding task when the words %s the document ask for one", (_name, content) => {
    expect(detectSustainedCodingIntent(content)).toBe(true);
  });

  it.each([
    ["the line above it", "Fix parser.ts and run the tests.\nUse the spec above."],
    ["the paragraph above it", "Fix parser.ts and run the tests.\n\nUse the spec above."],
    ["two paragraphs above it", "Fix parser.ts.\n\nAdd tests for it and run them.\n\nUse the spec above."],
  ])("keeps the task in %s when the last line only points at the document", (_name, request) => {
    const content = `${DOCUMENT}\n\n${request}`;
    expect(readOwnRequest(content)).toBe(request);
    expect(detectSustainedCodingIntent(content)).toBe(true);
  });

  it("reads a long request the user wrote, whose first words set the task", () => {
    const steps = Array.from({ length: 40 }, (_, n) => `${n + 1}. Keep the output of step ${n + 1} in its own column.`);
    const request = `# Report tool\n\nCreate report.ps1.\n\n${steps.join("\n")}`;
    expect(detectSustainedCodingIntent(request)).toBe(true);
    expect(detectSustainedCodingIntent(`${request}\n\nName the columns as shown above.`)).toBe(true);
  });

  it.each([
    ["in the middle", ["The nightly job went red.", "Please fix the failing test in parser.ts.", "Thanks!"]],
    [
      "before a loose use of the words",
      ["I need you to fix parser.ts and run the tests.", "Above all, keep the text of errors readable."],
    ],
  ])("keeps a request the user typed %s of a long message", (_name, [first, ...rest]) => {
    const background = "The build has been slow since Monday and nobody is sure why. ".repeat(30);
    const content = [first, background, ...rest].join("\n\n");
    expect(readOwnRequest(content)).toBe(content);
    expect(detectSustainedCodingIntent(content)).toBe(true);
  });

  it("leaves a message of ordinary length as it is", () => {
    const content = "Here is my plan.\n\nFix parser.ts.\n\nThe tests are above.";
    expect(readOwnRequest(content)).toBe(content);
  });
});
