import type { SkillTest, SkillTestResult, SkillTestRun, SkillTestsResponse } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import {
  conversationTitle,
  describeFixRequest,
  itemsFromText,
  joinItems,
  shortened,
  testsStanding,
  waitingTests,
} from "./skill-test-words";

const at = "2026-12-26T10:00:00.000Z";
const test = (testId: string): SkillTest => ({ testId, request: `Ask ${testId}`, mustMention: ["one"] });
const result = (testId: string, outcome: SkillTestResult["outcome"] = "passed"): SkillTestResult => ({
  testId,
  outcome,
  finishedAt: at,
});
const run = (status: SkillTestRun["status"], ...testIds: string[]): SkillTestRun => ({
  runId: "run-1",
  status,
  testIds,
  startedAt: at,
});
const answer = (
  tests: string[],
  results: SkillTestResult[],
  latest?: SkillTestRun,
): Pick<SkillTestsResponse, "tests" | "results" | "run"> => ({
  tests: tests.map(test),
  results,
  ...(latest ? { run: latest } : {}),
});

describe("the tests that still wait for an answer", () => {
  it("are those of the going run without a result, in the order of the list", () => {
    expect(waitingTests(answer(["a", "b", "c", "d"], [result("b")], run("running", "c", "b", "a")))).toEqual([
      "a",
      "c",
    ]);
  });

  it("leave out a test that was removed since", () => {
    expect(waitingTests(answer(["a"], [], run("running", "a", "gone")))).toEqual(["a"]);
  });

  it("are none once the run is over", () => {
    for (const status of ["finished", "stopped", "interrupted"] as const) {
      expect(waitingTests(answer(["a"], [], run(status, "a")))).toEqual([]);
    }
    expect(waitingTests(answer(["a"], []))).toEqual([]);
  });
});

describe("how the tests stand", () => {
  const words = (...standing: Parameters<typeof answer>) => {
    const { passed, rest } = testsStanding(answer(...standing));
    return [passed, ...rest].filter(Boolean).join(" ");
  };

  it("counts those that passed over all of them", () => {
    expect(words(["a", "b"], [result("a"), result("b", "missing")], run("finished", "a", "b"))).toBe(
      "1 of 2 tests passed.",
    );
    expect(words(["a"], [result("a")], run("finished", "a"))).toBe("1 of 1 test passed.");
  });

  it("says which got no answer and which have not run", () => {
    expect(words(["a", "b", "c", "d"], [result("a"), result("b", "no_answer")], run("finished", "a", "b"))).toBe(
      "1 of 4 tests passed. 1 test got no answer. 2 tests haven't run yet.",
    );
    expect(words(["a", "b"], [result("a", "no_answer")], run("finished", "a"))).toBe(
      "0 of 2 tests passed. 1 test got no answer. 1 test hasn't run yet.",
    );
  });

  it("says which results are older than their test or the skill", () => {
    const outdated = (testId: string): SkillTestResult => ({ ...result(testId), changedSince: ["skill"] });
    expect(words(["a", "b"], [outdated("a"), outdated("b")], run("finished", "a", "b"))).toBe(
      "2 of 2 tests passed. 2 results are from before a change.",
    );
    expect(words(["a", "b", "c"], [result("a"), outdated("b")], run("finished", "a"))).toBe(
      "2 of 3 tests passed. 1 result is from before a change. 1 test hasn't run yet.",
    );
  });

  it("tells what a stop or a cut-off left undone from what never ran", () => {
    expect(words(["a", "b", "c"], [result("a")], run("stopped", "a", "b"))).toBe(
      "1 of 3 tests passed. The run was stopped before 1 test was done. 1 test hasn't run yet.",
    );
    expect(words(["a", "b"], [], run("interrupted", "a", "b"))).toBe("The run was cut off before 2 tests were done.");
  });

  it("says nothing before anything ran, or without tests", () => {
    expect(words(["a", "b"], [])).toBe("");
    expect(words([], [], run("stopped", "gone"))).toBe("");
  });

  it("says nothing about a stop when everything in that run has its answer", () => {
    expect(words(["a"], [result("a")], run("stopped", "a"))).toBe("1 of 1 test passed.");
  });
});

describe("what a good answer must mention", () => {
  it("is written one per line", () => {
    expect(itemsFromText("  upgrade steps \r\n\n breaking  changes\nupgrade steps\n")).toEqual([
      "upgrade steps",
      "breaking changes",
    ]);
    expect(itemsFromText(" \n ")).toEqual([]);
  });

  it("reads as a list, also when a thing has a comma of its own", () => {
    expect(joinItems(["breaking changes", "upgrade steps"])).toBe("breaking changes, upgrade steps");
    expect(joinItems(["Paris, France", "Rome"])).toBe("Paris, France; Rome");
  });
});

describe("the message that asks for a better skill", () => {
  const failed = { skillName: "Release notes", request: "Write release notes.", missing: ["issue numbers"] };

  it("names the skill, the request and what was left out", () => {
    const request = "Write release notes.\n\nFor version 2.";
    expect(describeFixRequest({ ...failed, request, missing: ["issue\nnumbers", "upgrade steps"] }, 60_000)).toBe(
      [
        'Please improve the instructions of the skill "Release notes".',
        "",
        "I tested it with this request:",
        "> Write release notes.",
        ">",
        "> For version 2.",
        "",
        "The answer left out:",
        "- issue numbers",
        "- upgrade steps",
        "",
        "Read the skill's instructions, then show me what to change in them so that answers stop leaving this out.",
      ].join("\n"),
    );
  });

  it("says where the request goes on when it is too long", () => {
    const message = describeFixRequest({ ...failed, request: `First line\n${"x".repeat(5_000)}` }, 1_000);
    expect(message).toHaveLength(1_000);
    expect(message).toContain("I tested it with this request:\n> First line\n> xxx");
    expect(message).toContain(
      [
        "x…",
        "(The request goes on, but it is too long for this message.)",
        "The answer left out:\n- issue numbers",
        "Read the skill's instructions",
      ].join("\n\n"),
    );
  });

  it("says where the list of what was left out goes on, and keeps room for it beside a long request", () => {
    const missing = Array.from({ length: 500 }, (_, at) => `thing ${at}`);
    const short = describeFixRequest({ ...failed, missing }, 1_000);
    expect(short).toHaveLength(1_000);
    expect(short).toContain("> Write release notes.\n\nThe answer left out:\n- thing 0\n- thing 1\n");
    expect(short).toContain("…\n\n(The list goes on, but it is too long for this message.)\n\nRead the skill's");
    const long = describeFixRequest({ ...failed, missing, request: "x".repeat(5_000) }, 1_000);
    expect(long.length).toBeLessThanOrEqual(1_000);
    expect(long).toContain("(The request goes on,");
    expect(long).toContain("- thing 0\n- thing 1\n");
  });

  it("never cuts a character in half", () => {
    for (const longest of [1_000, 1_001]) {
      const message = describeFixRequest({ ...failed, request: "\u{1f410}".repeat(2_000) }, longest);
      expect(() => encodeURIComponent(message)).not.toThrow();
    }
  });

  it("goes into a conversation with a title that fits", () => {
    expect(conversationTitle("Release notes")).toBe("Improve the skill Release notes");
    expect(conversationTitle("x".repeat(200))).toHaveLength(120);
  });
});

it("shortens a request to its first words for a button's name", () => {
  expect(shortened("Write  release\nnotes")).toBe("Write release notes");
  expect(shortened(`${"word ".repeat(30)}end`)).toHaveLength(60);
  expect(shortened(`${"word ".repeat(30)}end`).endsWith("…")).toBe(true);
});

it("never cuts a character of a name or a title in half", () => {
  for (const before of [57, 58, 59]) {
    expect(() => encodeURIComponent(shortened(`${"x".repeat(before)}\u{1f410}xxx`))).not.toThrow();
  }
  for (const before of [99, 100, 101]) {
    expect(() => encodeURIComponent(conversationTitle(`${"x".repeat(before)}\u{1f410}xxx`))).not.toThrow();
  }
});
