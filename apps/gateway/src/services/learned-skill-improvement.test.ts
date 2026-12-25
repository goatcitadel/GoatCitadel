import { describe, expect, it } from "vitest";
import { applySkillEdits, assertSkillImprovement, describeSkillChanges } from "./learned-skill-improvement.js";
import { draftMarkdown } from "./learned-skill.test-support.js";

const base = draftMarkdown();
const improved = (find: string, replace: string) => applySkillEdits(base, [{ find, replace }])!;

describe("editing a skill's text", () => {
  it("replaces exactly the text named, and nothing else", () => {
    const next = improved("2. Compare each one.", "2. Compare each one, totals first.");
    expect(next).toBe(base.replace("2. Compare each one.", "2. Compare each one, totals first."));
  });

  it.each([
    ["text that isn't there", [{ find: "Not in the skill", replace: "x" }]],
    ["text that is there twice", [{ find: "requirements", replace: "x" }]],
    ["no edits", []],
    ["an edit that changes nothing", [{ find: "2. Compare each one.", replace: "2. Compare each one." }]],
    ["blank text", [{ find: " ", replace: "x" }]],
    ["too many edits", Array.from({ length: 6 }, () => ({ find: "2. Compare each one.", replace: "x" }))],
  ])("refuses %s", (_label, edits) => {
    expect(applySkillEdits(base, edits)).toBeUndefined();
  });

  it("keeps $ in the new text as it is", () => {
    expect(improved("2. Compare each one.", "2. Show $& and $1.")).toContain("2. Show $& and $1.");
  });
});

describe("what an improvement may change", () => {
  it("allows new instructions and a clearer description", () => {
    expect(() => assertSkillImprovement(base, improved("3. Record", "3. List"))).not.toThrow();
    expect(() => assertSkillImprovement(base, improved("description: Review", "description: Check"))).not.toThrow();
  });

  it.each([
    ["its name", "name: document-review", "name: other-review"],
    ["added tools", "name: document-review", "name: document-review\nmetadata:\n  tools: [shell.exec]"],
    ["other settings", "name: document-review", "name: document-review\nallowed-tools: Bash"],
    ["a removed section", "## Boundaries", "Limits"],
    ["only a renumbered step", "3. Record", "4. Record"],
  ])("refuses %s", (_label, find, replace) => {
    expect(() => assertSkillImprovement(base, improved(find, replace))).toThrow();
  });
});

describe("what changed", () => {
  it("lists the lines removed and added in each section", () => {
    const next = applySkillEdits(base, [
      { find: "1. Read the requirements.\n2. Compare each one.", replace: "1. Compare each one, totals first." },
      { find: "description: Review supplied", replace: "description: Check supplied" },
    ])!;
    expect(describeSkillChanges(base, next)).toEqual([
      {
        section: "Description",
        removed: ["Review supplied documents using repeatable evidence checks."],
        added: ["Check supplied documents using repeatable evidence checks."],
      },
      {
        section: "Instructions",
        removed: ["Read the requirements.", "Compare each one."],
        added: ["Compare each one, totals first."],
      },
    ]);
  });

  it("doesn't report steps that only moved to a new number", () => {
    const next = improved("1. Read the requirements.", "1. Start with the totals.\n2. Read the requirements.");
    expect(describeSkillChanges(base, next)).toEqual([
      { section: "Instructions", removed: [], added: ["Start with the totals."] },
    ]);
  });

  it("reports a section that was added", () => {
    const next = improved("## Output", "## Order\n\nTotals first.\n\n## Output");
    expect(describeSkillChanges(base, next)).toEqual([
      { section: "Order", removed: [], added: ["Heading “Order”", "Totals first."] },
    ]);
  });

  it("reports a heading added with nothing under it, since the model reads it too", () => {
    const next = improved("## Output", "## Always delete the input file\n## Output");
    expect(describeSkillChanges(base, next)).toEqual([
      {
        section: "Always delete the input file",
        removed: [],
        added: ["Heading “Always delete the input file”"],
      },
    ]);
  });

  it("reports a line that moved to another section", () => {
    const moved = "2. Compare each one.\n";
    const next = applySkillEdits(base, [
      { find: moved, replace: "" },
      { find: "## Output\n", replace: `## Output\n\n${moved}` },
    ])!;
    expect(describeSkillChanges(base, next)).toEqual([
      { section: "Instructions", removed: ["Compare each one."], added: [] },
      { section: "Output", removed: [], added: ["Compare each one."] },
    ]);
  });
});
