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

  it.each([
    ["to run something", "Run the tests in parser.ts."],
    ["in a numbered list", "1. Fix parser.ts.\n2. Run the tests."],
    ["in a list with its own lead-in", "Please fix these:\n\n- Fix parser.ts.\n- Run the tests."],
    ["in a list with blank lines", "1. Fix parser.ts.\n\n2. Run the tests."],
  ])("keeps a task %s before a last line that only points at the document", (_name, task) => {
    const content = `${DOCUMENT}\n\n${task}\n\nUse the spec above.`;
    expect(readOwnRequest(content)).toBe(`${task}\n\nUse the spec above.`);
    expect(detectSustainedCodingIntent(content)).toBe(true);
  });

  it("keeps a task list before a last line that says to do as the document does", () => {
    const request = "1. Fix parser.ts.\n2. Run the tests.\n\nDo it as the spec above says.";
    expect(readOwnRequest(`${DOCUMENT}\n\n${request}`)).toBe(request);
  });

  it("keeps a repository review before a last line that only points at the document", () => {
    const content = `${DOCUMENT}\n\nReview the repo for bugs.\n\nUse the spec above.`;
    expect(hasRepositoryReviewIntent(content)).toBe(true);
  });

  it("keeps the task in the paragraphs after a first line that only points at the document", () => {
    const request = "Use the spec below.\n\nImplement parser.ts.\n\nRun the tests.";
    const content = `${request}\n\n${DOCUMENT}`;
    expect(readOwnRequest(content)).toBe(request);
    expect(detectSustainedCodingIntent(content)).toBe(true);
  });

  it("keeps the task at the end of a long opening paragraph that points to a pasted document", () => {
    const request = `Use the spec below. ${"Keep the public behavior consistent. ".repeat(50)}Fix parser.ts.`;
    const content = `${request}\n\n${DOCUMENT}`;
    expect(readOwnRequest(content)).toBe(request);
    expect(detectSustainedCodingIntent(content)).toBe(true);
  });

  it.each([
    ["a list under a heading", "## Next steps\n\n1. Fix parser.ts.\n2. Run the tests.", "Use the spec above."],
    ["a list with a lead-in", "The team still has to:\n\n- Fix parser.ts.\n- Run the tests.", "Use the spec above."],
    ["a list that is not all work", "- Fix parser.ts.\n- The tests were run on Monday.", "Use the spec above."],
    ["a list the user asks about", "1. Fix parser.ts.\n2. Run the tests.", "Summarize the document above."],
  ])("leaves %s to the document it ends", (_name, ending, request) => {
    expect(readOwnRequest(`${DOCUMENT}\n\n${ending}\n\n${request}`)).toBe(request);
  });

  it("leaves a document's last instruction to it when the user only asks about the document", () => {
    const request = "Summarize the document above.";
    const content = `${DOCUMENT}\n\nRun the tests in parser.ts.\n\n${request}`;
    expect(readOwnRequest(content)).toBe(request);
    expect(detectSustainedCodingIntent(content)).toBe(false);
  });

  it("leaves a document's first instruction to it when the user only asks about the document", () => {
    const request = "Summarize the document below.";
    expect(readOwnRequest(`${request}\n\nBuild the project with build.ps1.\n\n${DOCUMENT}`)).toBe(request);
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

  it("answers a question about the document below whatever the document says at its end", () => {
    const request = "Explain the document below.";
    const content = `${request}\n\n${DOCUMENT}\n\nModify parser.ts using the spec above and validate the result.`;
    expect(readOwnRequest(content)).toBe(request);
    expect(detectSustainedCodingIntent(content)).toBe(false);
  });

  it.each(["Can you use the spec above?", "Could you please follow the spec above?"])(
    "keeps the task before a question that only says to use the document: %s",
    (last) => {
      const request = `Fix parser.ts and run the tests.\n\n${last}`;
      const content = `${DOCUMENT}\n\n${request}`;
      expect(readOwnRequest(content)).toBe(request);
      expect(detectSustainedCodingIntent(content)).toBe(true);
    },
  );

  it("keeps the task in the paragraphs after a question that only says to use the document", () => {
    const request = "Can you use the spec below?\n\nImplement parser.ts.\n\nRun the tests.";
    expect(readOwnRequest(`${request}\n\n${DOCUMENT}`)).toBe(request);
  });

  it.each(["Please follow these instructions.", "Can you follow these instructions?", "Can you fix these problems?"])(
    "keeps every section of a request the user laid out under headings: %s",
    (first) => {
      const background = "The build has been slow since Monday and nobody is sure why. ".repeat(30);
      const content = [
        first,
        `# Context\n\n${background}`,
        "# Requirements\n\nFix parser.ts and run the tests.",
        "# Delivery\n\nKeep the report concise.",
      ].join("\n\n");
      expect(readOwnRequest(content)).toBe(content);
      expect(detectSustainedCodingIntent(content)).toBe(true);
    },
  );

  it.each(["Keep the report concise.", "Add a short summary."])(
    "keeps every section of a request that starts with a heading and ends in: %s",
    (last) => {
      const background = "The build has been slow since Monday and nobody is sure why. ".repeat(30);
      const content = [
        `# Context\n\n${background}`,
        "# Requirements\n\nFix parser.ts and run the tests.",
        `# Delivery\n\n${last}`,
      ].join("\n\n");
      expect(readOwnRequest(content)).toBe(content);
      expect(detectSustainedCodingIntent(content)).toBe(true);
    },
  );

  it.each(["Write a short summary.", "Please review it."])(
    "leaves a document's work to it when the words after it ask for something else: %s",
    (request) => {
      const content = `${DOCUMENT}\n\n${request}`;
      expect(readOwnRequest(content).endsWith(`\n\n${request}`)).toBe(true);
      expect(detectSustainedCodingIntent(content)).toBe(false);
    },
  );

  it.each([
    ["in the paragraph after it", "Use the spec below.\n\nFix parser.ts and run the tests."],
    ["in the same paragraph", "Use the spec below. Fix parser.ts and run the tests."],
    ["in a numbered list", "Use the spec below.\n\n1. Fix parser.ts.\n2. Run the tests."],
    ["in a bulleted list", "Use the spec below.\n\n- Fix parser.ts.\n- Run the tests."],
  ])("keeps the task %s when the document's last line points back", (_name, request) => {
    for (const ending of ["", "\n\nRefer to the guide above for terminology."]) {
      const content = `${request}\n\n${DOCUMENT}${ending}`;
      expect(readOwnRequest(content)).toBe(request);
      expect(detectSustainedCodingIntent(content)).toBe(true);
    }
  });

  it("leaves a list that is not all work to the document it starts", () => {
    const content = `Use the spec below.\n\n- Fix parser.ts.\n- The tests were run on Monday.\n\n${DOCUMENT}`;
    expect(readOwnRequest(content)).toBe("Use the spec below.");
  });

  it("keeps the task after the document when the first line only points at it", () => {
    const request = "Fix parser.ts using the spec above and run the tests.";
    expect(readOwnRequest(`Use the spec below.\n\n${DOCUMENT}\n\n${request}`)).toBe(request);
  });

  it("leaves a message of ordinary length as it is", () => {
    const content = "Here is my plan.\n\nFix parser.ts.\n\nThe tests are above.";
    expect(readOwnRequest(content)).toBe(content);
  });
});
