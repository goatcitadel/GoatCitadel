import { describe, expect, it } from "vitest";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import type { ComparedThing, WorkComparison } from "./chat-finished-work-comparison.js";
import { readWorkResults } from "./chat-finished-work-results.js";
import { judgeFinishedWork } from "./chat-finished-work-verdict.js";

const REQUEST = "Fix the rounding in src/price.ts and run the tests.";

function run(
  toolRunId: string,
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown> = {},
  extra: Partial<ChatToolRunRecord> = {},
): ChatToolRunRecord {
  return {
    toolRunId,
    turnId: "turn-1",
    sessionId: "session-1",
    toolName,
    status: "executed",
    startedAt: "2026-12-26T00:00:00.000Z",
    finishedAt: "2026-12-26T00:00:01.000Z",
    args,
    result,
    ...extra,
  };
}
const edit = (id: string, path = "src/price.ts") => run(id, "fs.patch", { path }, { path });
const command = (id: string, text: string, exitCode = 0) =>
  run(id, "shell.exec", { command: text }, { command: text, exitCode });
const tests = (id: string, exitCode = 0) => command(id, "pnpm test", exitCode);
const page = (id: string) =>
  run(id, "browser.navigate", { url: "https://a.example" }, { url: "https://a.example", text: "Release notes" });

const thing = (text: string, more: Partial<ComparedThing> = {}): ComparedThing => ({
  thing: text,
  shownBy: [],
  failedIn: [],
  inReply: false,
  ...more,
});
const compared = (things: ComparedThing[], unsupported: string[] = []): WorkComparison => ({ things, unsupported });

function judge(
  toolRuns: ChatToolRunRecord[],
  comparison: WorkComparison | undefined,
  request = REQUEST,
  task: "coding" | "research" = "coding",
) {
  const things = judgeFinishedWork({ request, task, results: readWorkResults(toolRuns), comparison });
  return { things, stillToDo: things.filter((entry) => entry.open).map((entry) => entry.text) };
}

describe("a thing is shown only by a recorded result that worked", () => {
  it("keeps the results that show each thing", () => {
    const verdict = judge(
      [edit("a"), tests("b")],
      compared([
        thing("Fix the rounding in src/price.ts", { shownBy: ["r1"] }),
        thing("Run the tests", { shownBy: ["r2"] }),
      ]),
    );
    expect(verdict.things).toEqual([
      { text: "Fix the rounding in src/price.ts", state: "shown", toolRunIds: ["a"] },
      { text: "Run the tests", state: "shown", toolRunIds: ["b"] },
    ]);
    expect(verdict.stillToDo).toEqual([]);
  });

  it("does not let the model invent results or point at ones that failed", () => {
    const failed = run("b", "fs.patch", { path: "src/price.ts" }, {}, { status: "failed", error: "No match" });
    const verdict = judge(
      [run("a", "fs.read", { path: "src/price.ts" }, { content: "x" }), failed],
      compared([
        thing("Fix the rounding in src/price.ts", { shownBy: ["r9", "nonsense"] }),
        thing("Rename the helper", { shownBy: ["r2"] }),
        thing("Remove the old export", { shownBy: ["r1"], inReply: true }),
      ]),
      "Fix the rounding in src/price.ts, rename the helper and remove the old export.",
    );
    expect(verdict.things.map(({ text, state, toolRunIds }) => [text, state, toolRunIds])).toEqual([
      ["Fix the rounding in src/price.ts", "unconfirmed", []],
      ["Rename the helper", "not_done", ["b"]],
      // Reading a file, or saying so, never shows that something was changed.
      ["Remove the old export", "unconfirmed", []],
    ]);
    expect(verdict.stillToDo).toEqual([
      "Fix the rounding in src/price.ts",
      "Rename the helper",
      "Remove the old export",
    ]);
  });

  it("does not call a thing failed when a later try on the same file, page or command worked", () => {
    const failed = (id: string, toolName: string, args: Record<string, unknown>) =>
      run(id, toolName, args, {}, { status: "failed", error: "No match" });
    const wrote = run("b", "fs.write", { path: "src/price.ts" });
    const fix = compared([thing("Fix the rounding in src/price.ts", { failedIn: ["r1"] })]);
    // The model only named the failed try. Whether the later one did all of it isn't known.
    expect(judge([failed("a", "fs.patch", { path: "src/price.ts" }), wrote], fix).things[0]).toEqual({
      text: "Fix the rounding in src/price.ts",
      state: "unconfirmed",
      toolRunIds: [],
      reason: "No recorded result shows this.",
      open: true,
    });
    const migrate = compared([thing("Migrate the database", { shownBy: ["r1"] })]);
    const tries = [command("a", "npm run migrate", 1), command("b", "npm run migrate")];
    expect(judge(tries, migrate, "Migrate the database.").things[0]!.state).toBe("unconfirmed");
    expect(
      judge([...tries].reverse(), compared([thing("Migrate the database", { failedIn: ["r2"] })])).things[0],
    ).toMatchObject({ state: "not_done", toolRunIds: ["a"] });
    // Another file, or only reading the same one, repairs nothing.
    for (const other of [edit("b", "src/tax.ts"), run("b", "fs.read", { path: "src/price.ts" }, { content: "x" })]) {
      expect(judge([failed("a", "fs.patch", { path: "src/price.ts" }), other], fix).things[0]!.state).toBe("not_done");
    }
  });

  it("accepts an answer in the reply for a thing that only asks for words", () => {
    const verdict = judge([edit("a")], compared([thing("Explain why it happened", { inReply: true })]), "Fix it.");
    expect(verdict.things).toEqual([{ text: "Explain why it happened", state: "in_reply", toolRunIds: [] }]);
  });

  it("knows a search that found nothing for the answer it is", () => {
    const text = "Fix the typo recieve across the repo and confirm none are left";
    const search = command("b", "rg -n recieve", 1);
    for (const named of [{ shownBy: ["r1", "r2"] }, { shownBy: ["r1"], failedIn: ["r2"] }]) {
      expect(judge([edit("a"), search], compared([thing(text, named)]), text).things[0]!.state).toBe("shown");
    }
  });

  it("needs more than helpers that did only a part", () => {
    const text = "Compare the pumps with their manuals";
    const found = [{ status: "completed", output: "Pump A runs at 3 bar." }, { status: "failed" }];
    const helpers = run("a", "agent.fanout", {}, { status: "partial", results: found });
    const alone = judge([helpers], compared([thing(text, { shownBy: ["r1"] })]), text, "research");
    expect(alone.things[0]).toEqual({
      text,
      state: "unconfirmed",
      toolRunIds: ["a"],
      reason: "Only part of this was done.",
      open: true,
    });
    const rest = judge([helpers, page("b")], compared([thing(text, { shownBy: ["r1", "r2"] })]), text, "research");
    expect(rest.things).toEqual([{ text, state: "shown", toolRunIds: ["a", "b"] }]);
  });
});

describe("a thing of which one part failed", () => {
  const text = "Fix the rounding in src/price.ts and in src/tax.ts";
  const failed = (id: string, path: string) =>
    run(id, "fs.patch", { path }, {}, { status: "failed", error: "No match" });
  const partly = compared([thing(text, { shownBy: ["r1"], failedIn: ["r2"] })]);

  it("is not shown by the result of the other part", () => {
    expect(judge([edit("a"), failed("b", "src/tax.ts")], partly, text).things[0]).toEqual({
      text,
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "Part of this failed.",
      open: true,
    });
  });

  it("is shown when a later result repaired exactly that part", () => {
    const tries = (repair: ChatToolRunRecord) => [edit("a"), failed("b", "src/tax.ts"), repair];
    expect(judge(tries(edit("c", "src/tax.ts")), partly, text).things[0]).toMatchObject({ state: "shown" });
    expect(judge(tries(edit("c", "src/other.ts")), partly, text).things[0]).toMatchObject({ state: "unconfirmed" });
  });

  it("is repaired by a later check that covers the failed one", () => {
    const fix = compared([thing("Fix the rounding in src/price.ts", { shownBy: ["r2"], failedIn: ["r1"] })]);
    const [failing, wider, other] = [
      command("a", "npx vitest run src/price.test.ts", 1),
      command("c", "pnpm test"),
      command("c", "npx vitest run src/tax.test.ts"),
    ];
    expect(judge([failing, edit("b"), wider], fix).things[0]).toMatchObject({ state: "shown", toolRunIds: ["b"] });
    expect(judge([failing, edit("b"), other], fix).things[0]).toMatchObject({ reason: "Part of this failed." });
  });

  it("is not gone on with when the person or a rule stopped it", () => {
    const stopped = (result: Record<string, unknown>) =>
      judge([edit("a"), run("b", "fs.delete", { path: "x" }, result, { status: "blocked" })], partly, text).things[0];
    expect(stopped({ approvalOutcome: "denied" })).toEqual({
      text,
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "You didn't approve part of this.",
    });
    expect(stopped({})).toMatchObject({ state: "unconfirmed", reason: "Part of this was blocked." });
  });

  it("isn't made up for by another call when a write was refused or may have gone through", () => {
    const write = (id: string, content: string, result = {}, extra: Partial<ChatToolRunRecord> = {}) =>
      run(id, "fs.write", { path: "src/tax.ts", content }, result, extra);
    const unclear = write("b", "new", { manualReconciliationRequired: true }, { status: "failed" });
    const refused = write("b", "new", { approvalOutcome: "denied" }, { status: "blocked" });
    const after = (first: ChatToolRunRecord, content: string) =>
      judge([edit("a"), first, write("c", content)], partly, text).things[0];
    expect(after(unclear, "new")).toMatchObject({ state: "shown" });
    expect(after(unclear, "other")).toEqual({
      text,
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "It isn't clear whether part of this went through. Check before it is done again.",
    });
    expect(after(refused, "other")).toMatchObject({ reason: "You didn't approve part of this." });
  });

  it("waits no longer for a command whose end was recorded later", () => {
    const build = "node scripts/export.js";
    const started = run("a", "shell.exec_background", { command: build }, { status: "running", outputId: "o1" });
    const ended = run(
      "b",
      "shell.background_output",
      { outputId: "o1" },
      { command: build, running: false, exitCode: 0 },
    );
    const request = "Export the orders in the shop repository.";
    const exported = compared([thing("Export the orders", { shownBy: ["r1", "r2"] })]);
    expect(judge([started, ended], exported, request).things[0]).toMatchObject({ state: "shown" });
    expect(judge([started], exported, request).things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "This was still running when the reply ended.",
    });
  });

  it("believes the comparison when it reads a failure in a result that ended well", () => {
    const deploy = compared([thing("Deploy the shop", { shownBy: ["r1"], failedIn: ["r1"] })]);
    expect(judge([command("a", "./deploy.sh")], deploy, "Fix the bug and deploy the shop.").things[0]).toEqual({
      text: "Deploy the shop",
      state: "unconfirmed",
      toolRunIds: ["a"],
      reason: "It isn't clear that this worked.",
      open: true,
    });
  });
});

describe("a thing that was not compared again after more work", () => {
  const outdated = compared([
    thing("Run the tests", { isOutdated: true }),
    thing("Add a line to the changelog", { isOutdated: true }),
  ]);

  it("is judged by what the server can see itself, and otherwise says that nobody looked", () => {
    const request = "Fix the rounding in src/price.ts, run the tests and add a line to the changelog.";
    expect(judge([edit("a"), tests("b", 1)], outdated, request).things).toEqual([
      {
        text: "Run the tests",
        state: "unconfirmed",
        toolRunIds: ["b"],
        reason: "The tests failed the last time they ran.",
        open: true,
      },
      {
        text: "Add a line to the changelog",
        state: "unconfirmed",
        toolRunIds: [],
        reason: "This wasn't compared again after the last work.",
        open: true,
      },
    ]);
    // A run that passed shows no more than itself.
    expect(judge([edit("a"), tests("b")], outdated, request).things[0]).toMatchObject({
      state: "unconfirmed",
      toolRunIds: ["b"],
    });
  });
});

describe("a check has to pass after the last file change", () => {
  const asked = compared([thing("Run the tests", { shownBy: ["r1"] })]);

  it("finds the passing run itself, whatever the model named", () => {
    const verdict = judge([edit("a"), tests("b")], asked);
    expect(verdict.things[0]).toEqual({ text: "Run the tests", state: "shown", toolRunIds: ["b"] });
  });

  it("does not accept a run from before the last change", () => {
    const verdict = judge([tests("a"), edit("b")], asked);
    expect(verdict.things[0]).toEqual({
      text: "Run the tests",
      state: "unconfirmed",
      toolRunIds: ["a"],
      reason: "The tests passed before the last file change, not after it.",
      open: true,
    });
  });

  it("still counts after a change to a document, a commit or a lookup", () => {
    const later = [tests("b"), edit("c", "CHANGELOG.md"), command("d", "git commit -am fix"), command("e", "ls")];
    expect(judge([edit("a"), ...later], asked).things[0]).toMatchObject({ state: "shown", toolRunIds: ["b"] });
  });

  it("says when another command may have changed files since", () => {
    expect(judge([edit("a"), tests("b"), command("c", "node seed.js")], asked).things[0]).toEqual({
      text: "Run the tests",
      state: "shown",
      toolRunIds: ["b"],
      reason: "Another command ran after it and may have changed files.",
    });
  });

  it("calls a check that failed after the last change undone only when the comparison says so too", () => {
    const toolRuns = [edit("a"), tests("b"), tests("c", 1)];
    const failed = {
      text: "Run the tests",
      state: "unconfirmed",
      toolRunIds: ["c"],
      reason: "The tests failed the last time they ran.",
      open: true,
    };
    expect(judge(toolRuns, asked).things[0]).toEqual(failed);
    for (const named of [{ failedIn: ["r3"] }, { shownBy: ["r3"] }]) {
      expect(judge(toolRuns, compared([thing("Run the tests", named)])).things[0]).toEqual({
        ...failed,
        state: "not_done",
      });
    }
  });

  it("does not call a failure final when files changed after it", () => {
    expect(judge([tests("a", 1), edit("b")], asked).things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "The tests failed and didn't run again after the last file change.",
    });
  });

  it("does not let a narrower run make up for a wider one that failed", () => {
    const narrow = command("c", "npx vitest run src/price.test.ts");
    expect(judge([edit("a"), tests("b", 1), narrow], asked).things[0]).toMatchObject({
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "The tests failed in an earlier run that wasn't repeated.",
    });
    expect(judge([edit("a"), narrow, tests("d")], asked).things[0]).toMatchObject({ state: "shown" });
  });

  it("says when nothing recorded shows how the check ended", () => {
    const hidden = run(
      "b",
      "shell.exec",
      { command: 'bash -c "pnpm test | tail -5"' },
      { command: "x", exitCode: 0, stdout: "..." },
    );
    expect(judge([edit("a"), hidden], asked).things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "The recorded output doesn't show whether the tests passed.",
    });
    expect(judge([edit("a")], asked).things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "No recorded result shows that the tests ran.",
    });
  });

  it("does not try a check again that a rule stopped", () => {
    const stopped = run("b", "tests.run", {}, {}, { status: "blocked", error: "Not allowed" });
    const verdict = judge([edit("a"), stopped], asked);
    const blocked = { text: "Run the tests", toolRunIds: ["b"], reason: "This was blocked." };
    expect(verdict.things[0]).toEqual({ ...blocked, state: "unconfirmed" });
    expect(verdict.stillToDo).toEqual([]);
    const linked = compared([thing("Run the tests", { failedIn: ["r2"] })]);
    expect(judge([edit("a"), stopped], linked).things[0]).toEqual({ ...blocked, state: "not_done" });
    // They ran in another way after that.
    expect(
      judge([edit("a"), stopped, tests("c")], compared([thing("Run the tests", { shownBy: ["r3"], failedIn: ["r2"] })]))
        .things[0],
    ).toMatchObject({ state: "shown", toolRunIds: ["c"] });
  });

  it("tries a check again whose folder couldn't be read", () => {
    const unread = { workspacePathBridge: { status: "blocked", reasonCode: "canonicalization_failed" } };
    const verdict = judge([edit("a"), run("b", "tests.run", { cwd: "C:/shop" }, unread, { status: "blocked" })], asked);
    expect(verdict.things[0]).toMatchObject({
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "The last try failed.",
    });
    expect(verdict.stillToDo).toEqual(["Run the tests"]);
  });

  it("leaves a passing run open to doubt when the comparison names no result", () => {
    const verdict = judge([edit("a"), tests("b")], compared([thing("Run the tests for the cart")]));
    expect(verdict.things[0]).toEqual({
      text: "Run the tests for the cart",
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "The tests passed, but it isn't clear that this covers what you asked for.",
    });
  });

  it("takes a command that the comparison names for the check, also when nothing here knows it", () => {
    const script = "./scripts/check-all.sh";
    const named = compared([thing("Run the tests", { shownBy: ["r2"] })]);
    expect(judge([edit("a"), command("b", script)], named).things[0]).toEqual({
      text: "Run the tests",
      state: "shown",
      toolRunIds: ["b"],
    });
    expect(judge([edit("a"), command("b", script), edit("c")], named).things[0]).toMatchObject({
      reason: "The tests passed before the last file change, not after it.",
    });
    expect(judge([edit("a"), command("b", script, 1)], named).things[0]).toMatchObject({ state: "not_done" });
    // A command whose purpose is known is not a test run, whatever the comparison says.
    expect(judge([edit("a"), command("b", "git commit -am fix")], named).things[0]).toMatchObject({
      reason: "No recorded result shows that the tests ran.",
    });
  });

  it("wants a passing run also when the change was made where nothing records it", () => {
    const text = "Fix the failing tests in this repo";
    const byScript = (...rest: ChatToolRunRecord[]) => [tests("a", 1), command("b", "node fix.js"), ...rest];
    const named = compared([thing(text, { shownBy: ["r2"] })]);
    expect(judge(byScript(), named, text).things).toEqual([
      expect.objectContaining({ state: "unconfirmed", reason: "The tests failed the last time they ran." }),
    ]);
    const hidden = run("c", "shell.exec", { command: 'bash -c "pnpm test | tail -5"' }, { exitCode: 0, stdout: "..." });
    expect(judge(byScript(hidden), named, text).things[0]).toMatchObject({
      state: "unconfirmed",
      toolRunIds: ["b", "c"],
      reason: "The recorded output doesn't show whether the tests passed.",
    });
    expect(judge(byScript(tests("c")), named, text).things[0]).toMatchObject({
      state: "shown",
      toolRunIds: ["b", "c"],
    });
  });

  it("wants a passing run after a failing test was written and the bug fixed", () => {
    const request = "Write a failing test for the rounding, then fix the bug and make sure all tests pass.";
    const toolRuns = [edit("a", "src/price.test.ts"), tests("b", 1), edit("c"), tests("d", 1)];
    const named = (name: string) => compared([thing("Make sure all tests pass", { shownBy: [name] })]);
    expect(judge(toolRuns, named("r4"), request).things[0]).toMatchObject({ state: "not_done" });
    expect(judge([...toolRuns, tests("e")], named("r5"), request).things[0]).toMatchObject({ state: "shown" });
  });

  it("takes any finished run when the reply changed nothing", () => {
    const only = compared([thing("Run the tests", { shownBy: [] })]);
    expect(judge([tests("a", 1)], only, "Run the tests in this repo and tell me what fails.").things[0]).toEqual({
      text: "Run the tests",
      state: "shown",
      toolRunIds: ["a"],
    });
  });
});

describe("a check that is only one part of a thing", () => {
  const push = (id: string, exitCode = 0) => command(id, "git push", exitCode);
  const request = "Fix the bug in src/price.ts and push it once the tests pass.";
  const once = "Push it once the tests pass";
  const done = [edit("a"), tests("b"), push("c")];

  it.each([once, "If all tests pass, push it"])("needs both parts of: %s", (text) => {
    const named = (more: Partial<ComparedThing>) => compared([thing(text, more)]);
    expect(judge(done, named({ shownBy: ["r3"] }), request).things).toEqual([
      { text, state: "shown", toolRunIds: ["b", "c"] },
    ]);
    // Nothing was pushed, or pushing failed.
    expect(judge(done.slice(0, 2), named({ shownBy: ["r2"] }), request).things).toEqual([
      { text, state: "unconfirmed", toolRunIds: [], reason: "No recorded result shows this.", open: true },
    ]);
    const failed = [...done.slice(0, 2), push("c", 1)];
    expect(judge(failed, named({ shownBy: ["r2"], failedIn: ["r3"] }), request).things).toEqual([
      { text, state: "not_done", toolRunIds: ["c"], reason: "The last try failed.", open: true },
    ]);
    // It was pushed although the tests fail.
    expect(judge([edit("a"), tests("b", 1), push("c")], named({ shownBy: ["r3"] }), request).things).toEqual([
      {
        text,
        state: "unconfirmed",
        toolRunIds: ["b", "c"],
        reason: "The tests failed the last time they ran.",
        open: true,
      },
    ]);
  });

  it("is not enough for the change that the same thing asks for", () => {
    const text = "Fix the rounding in src/price.ts and run the tests";
    const named = (...shownBy: string[]) => compared([thing(text, { shownBy })]);
    expect(judge([edit("a"), tests("b")], named("r2")).things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "No recorded result shows this.",
    });
    expect(judge([edit("a"), tests("b")], named("r1", "r2")).things).toEqual([
      { text, state: "shown", toolRunIds: ["a", "b"] },
    ]);
  });

  it("shows by itself that failing tests were repaired", () => {
    const text = "Fix the failing tests in this repo";
    const last = compared([thing(text, { shownBy: ["r3"] })]);
    expect(judge([tests("a", 1), edit("b"), tests("c")], last, text).things[0]).toMatchObject({ state: "shown" });
    // Nothing recorded failed before, so a passing run alone doesn't show what was repaired.
    expect(judge([edit("a"), edit("b"), tests("c")], last, text).things[0]).toMatchObject({ state: "unconfirmed" });
  });

  it("is no part of a thing that only names the tool", () => {
    const text = "Remove the eslint-disable comment there";
    const verdict = judge([edit("a")], compared([thing(text, { shownBy: ["r1"] })]), `Fix price.ts. ${text}.`);
    expect(verdict.things).toEqual([{ text, state: "shown", toolRunIds: ["a"] }]);
  });
});

describe("what the server finds without the model", () => {
  it("adds a check the request asks for when the model left it out", () => {
    const verdict = judge([edit("a")], compared([thing("Fix the rounding in src/price.ts", { shownBy: ["r1"] })]));
    expect(verdict.things[1]).toEqual({
      text: "Passing tests",
      state: "unconfirmed",
      toolRunIds: [],
      reason: "No recorded result shows that the tests ran.",
      open: true,
    });
  });

  it("mentions a failing or outdated check nobody asked for, but never calls the work undone for it", () => {
    const request = "Fix the rounding in src/price.ts.";
    const done = compared([thing("Fix the rounding in src/price.ts", { shownBy: ["r1"] })]);
    const failing = judge([edit("a"), command("b", "pnpm lint", 1)], done, request);
    expect(failing.things[1]).toEqual({
      text: "Passing lint check",
      state: "unconfirmed",
      toolRunIds: ["b"],
      reason: "The lint check failed the last time it ran.",
      open: true,
    });
    expect(judge([edit("a"), tests("b"), edit("c")], done, request).things[1]).toMatchObject({
      text: "Passing tests",
      state: "unconfirmed",
    });
    // Nobody asked for a check and none ran: nothing to say.
    expect(judge([edit("a")], done, request).things).toHaveLength(1);
  });

  it("leaves a failing test alone when a failing test is what was asked for", () => {
    const request = "Write a failing test for the bug in src/price.ts.";
    const verdict = judge(
      [edit("a", "src/price.test.ts"), tests("b", 1)],
      compared([thing("Write a failing test for the bug", { shownBy: ["r1"] })]),
      request,
    );
    expect(verdict.things).toEqual([{ text: "Write a failing test for the bug", state: "shown", toolRunIds: ["a"] }]);
  });

  it("looks for the files a request asks for", () => {
    const request = "Research PostgreSQL and SQLite with sources and save it to summary.md.";
    const asked = compared([thing("Save the comparison to summary.md", { shownBy: ["r1"] })]);
    expect(judge([page("a")], asked, request, "research").things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "No recorded result wrote summary.md.",
    });
    expect(judge([page("a"), edit("b", "docs/summary.md")], asked, request, "research").things[0]).toEqual({
      text: "Save the comparison to summary.md",
      state: "shown",
      toolRunIds: ["b"],
    });
    const byCommand = command("c", 'pwsh -Command "Set-Content docs/Summary.md done"');
    expect(judge([page("a"), byCommand], asked, request, "research").things[0]).toMatchObject({ state: "shown" });
    // Work done elsewhere may have written it, but nothing it reported says so.
    const elsewhere = run("d", "code_mode.request", {}, { ok: true });
    expect(judge([page("a"), elsewhere], asked, request, "research").things[0]).toMatchObject({
      state: "unconfirmed",
    });
    const removed = run("e", "fs.delete", { path: "docs/summary.md" }, {});
    expect(
      judge([page("a"), edit("b", "docs/summary.md"), removed], asked, request, "research").things[0],
    ).toMatchObject({ state: "unconfirmed" });
    expect(
      judge([page("a")], compared([thing("Compare them", { inReply: true })]), request, "research").things,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: "A file named summary.md", state: "unconfirmed" })]),
    );
  });

  it("doesn't count a file that was moved or deleted after it was written", () => {
    const request = "Research PostgreSQL and SQLite with sources and save it to summary.md.";
    const asked = compared([thing("Save the comparison to summary.md", { shownBy: ["r2"] })]);
    const after = (later: ChatToolRunRecord, text = request) =>
      judge([page("a"), edit("b", "docs/summary.md"), later], asked, text, "research").things[0]!;
    const move = (to: string, extra: Partial<ChatToolRunRecord> = {}) =>
      run("c", "fs.move", { from: "docs/summary.md", to }, { from: "docs/summary.md", to }, extra);
    for (const gone of [
      move("docs/archive.md"),
      run("c", "fs.delete", { path: "docs/summary.md" }),
      command("c", "rm docs/summary.md"),
      command("c", "git mv docs/summary.md docs/archive.md"),
    ]) {
      expect(after(gone)).toEqual({
        text: "Save the comparison to summary.md",
        state: "unconfirmed",
        toolRunIds: ["b", "c"],
        reason: "summary.md was moved or deleted later.",
        open: true,
      });
    }
    // It has the same name in another folder, or it is still where it was.
    for (const stays of [
      move("reports/summary.md"),
      move("docs/archive.md", { status: "failed", error: "EPERM" }),
      command("c", "mv docs/summary.md reports"),
      command("c", "rm docs/old-summary.md"),
      command("c", "cp docs/summary.md docs/archive.md"),
      run("c", "fs.delete", { path: "docs/summary.md" }, { approvalOutcome: "denied" }, { status: "blocked" }),
    ]) {
      expect(after(stays).state).toBe("shown");
    }
    const steps = (...runs: ChatToolRunRecord[]) =>
      judge([page("a"), ...runs], asked, request, "research").things[0]!.state;
    // Only the first draft of it was cleaned up.
    expect(
      steps(
        edit("b", "tmp/summary.md"),
        command("c", "cp tmp/summary.md docs/summary.md"),
        command("d", "rm tmp/summary.md"),
      ),
    ).toBe("shown");
    expect(
      steps(edit("b", "tmp/summary.md"), command("c", "cp tmp/summary.md docs/"), command("d", "rm tmp/summary.md")),
    ).toBe("shown");
    expect(
      steps(
        edit("b", "tmp/summary.md"),
        run("c", "fs.copy", { from: "tmp/summary.md", to: "docs" }),
        run("d", "fs.delete", { path: "tmp/summary.md" }),
      ),
    ).toBe("shown");
    expect(steps(edit("b", "docs/summary.md"), command("c", "rm old/summary.md"))).toBe("shown");
    // The same place, written in another way.
    expect(steps(edit("b", "./docs/summary.md"), command("c", 'cmd /c del "C:\\shop\\docs\\summary.md"'))).toBe(
      "unconfirmed",
    );
    // What ran after it may have made the file again.
    expect(
      steps(edit("b", "docs/summary.md"), command("c", "rm docs/summary.md"), command("d", "python make_report.py")),
    ).toBe("shown");
    // The request itself wants it gone in the end.
    expect(after(move("docs/archive.md"), `${request} Then rename it to archive.md.`).state).toBe("shown");
    expect(after(move("docs/archive.md"), `${request} Then move the file to archive.md.`).state).toBe("shown");
    expect(after(move("docs/archive.md"), `${request} Remove the dead code.`).state).toBe("unconfirmed");
    // Written once more.
    const again = [page("a"), edit("b", "docs/summary.md"), move("docs/archive.md"), edit("d", "docs/summary.md")];
    expect(judge(again, asked, request, "research").things[0]!.state).toBe("shown");
    // Nothing wrote it in the first place.
    expect(
      judge([page("a"), run("c", "fs.delete", { path: "summary.md" })], asked, request, "research").things[0],
    ).toMatchObject({
      reason: "No recorded result wrote summary.md.",
    });
  });

  it("knows a file that a connected service wrote", () => {
    const request = "Research the prices of both pumps with sources and save them to pricing.csv.";
    const saved = run("b", "mcp.drive.create_file", { title: "pricing.csv" }, { output: { id: "1" } });
    const named = compared([thing("Save them to pricing.csv", { shownBy: ["r2"] })]);
    expect(judge([page("a"), saved], named, request, "research").things).toEqual([
      { text: "Save them to pricing.csv", state: "shown", toolRunIds: ["b"] },
    ]);
  });

  it("knows a note that text was added to, so nothing is added twice", () => {
    const request = "Research tulips with sources and save the result to Ideas.md in my vault.";
    const asked = compared([thing("Save the result to Ideas.md", { shownBy: ["r2"] })]);
    const added = (id: string, note = "Projects/Ideas.md", more: Partial<ChatToolRunRecord> = {}) =>
      run(id, "obsidian.append", { note, text: `Tulips ${id}` }, { note, title: "Ideas", created: false }, more);
    expect(judge([page("a"), added("b")], asked, request, "research")).toEqual({
      things: [{ text: "Save the result to Ideas.md", state: "shown", toolRunIds: ["b"] }],
      stillToDo: [],
    });
    expect(judge([page("a"), added("b", "Garden.md")], asked, request, "research").things[0]).toMatchObject({
      state: "unconfirmed",
      reason: "No recorded result wrote Ideas.md.",
    });
    // Nobody can tell whether this one is in the note, so it is never tried again.
    const unknown = added("b", "Projects/Ideas.md", {
      status: "failed",
      error: "GoatCitadel can't tell whether the text was added.",
      effectOutcomeKind: "uncertain",
    });
    expect(judge([page("a"), { ...unknown, result: undefined }], asked, request, "research")).toMatchObject({
      things: [{ state: "unconfirmed", toolRunIds: ["b"] }],
      stillToDo: [],
    });
    // Nothing was added at first, and then the text was, in other words.
    const failed = added("b", "Projects/Ideas.md", {
      status: "failed",
      error: "Nothing was added.",
      effectOutcomeKind: "none",
    });
    const repaired = compared([thing("Save the result to Ideas.md", { shownBy: ["r3"], failedIn: ["r2"] })]);
    expect(judge([page("a"), failed, added("c")], repaired, request, "research").things[0]).toMatchObject({
      state: "shown",
      toolRunIds: ["c"],
    });
  });

  it("doesn't take words in the reply for text in a note", () => {
    const request = "Research tulips with sources and add a short summary to my Garden note.";
    const inReply = (text: string) =>
      judge([page("a")], compared([thing(text, { inReply: true })]), request, "research").things[0]!.state;
    for (const intoNote of [
      "Add a short summary to my Garden note",
      "Write a comparison into the Garden note",
      "Write the list in my notes",
      "Create an overview in Obsidian",
    ]) {
      expect(inReply(intoNote)).toBe("unconfirmed");
    }
    for (const forTheReply of [
      "Write a summary of my notes",
      "Write a short note about tulips",
      "Create an overview",
    ]) {
      expect(inReply(forTheReply)).toBe("in_reply");
    }
  });

  it("does not ask for a file that is only sent", () => {
    const request = "Fix the bug in src/price.ts and email summary.md to Anna.";
    const mail = run("b", "gmail.send", { to: "anna@a.example" }, {}, { status: "failed", error: "No access" });
    const verdict = judge(
      [edit("a"), mail],
      compared([
        thing("Fix the bug in src/price.ts", { shownBy: ["r1"] }),
        thing("Email summary.md to Anna", { failedIn: ["r2"] }),
      ]),
      request,
    );
    expect(verdict.things.map(({ text, state }) => [text, state])).toEqual([
      ["Fix the bug in src/price.ts", "shown"],
      ["Email summary.md to Anna", "not_done"],
    ]);
  });

  it("wants an opened source for research; search hits show nothing", () => {
    const request = "Research and compare PostgreSQL and SQLite using official sources.";
    const search = run("a", "browser.search", { query: "x" }, { results: [{ snippet: "x" }] });
    const claimed = compared([thing("Use official sources", { shownBy: ["r1"] })]);
    const verdict = judge([search], claimed, request, "research");
    expect(verdict.things.map(({ text, state }) => [text, state])).toEqual([
      ["Use official sources", "unconfirmed"],
      ["An answer based on opened sources", "unconfirmed"],
    ]);
    expect(
      judge([search, page("b")], compared([thing("Use official sources", { shownBy: ["r2"] })]), request, "research")
        .things,
    ).toEqual([{ text: "Use official sources", state: "shown", toolRunIds: ["b"] }]);
    // Reading and running nothing at all is a finding too, not a crash.
    expect(judge([], undefined, request, "research").things).toHaveLength(1);
  });

  it("lists what it finds itself only once when Continue asks for it by its name", () => {
    const text = "An answer based on opened sources";
    const verdict = judge([], compared([thing(text)]), `Finish what is missing: ${text}`, "research");
    expect(verdict.things.map((entry) => entry.text)).toEqual([text]);
  });

  it("still gives its own findings when there is no comparison", () => {
    expect(judge([tests("a"), edit("b")], undefined).things).toEqual([
      {
        text: "Passing tests",
        state: "unconfirmed",
        toolRunIds: ["a"],
        reason: "The tests passed before the last file change, not after it.",
        open: true,
      },
    ]);
  });
});

describe("what can still be done", () => {
  const blocked = (id: string, extra: Partial<ChatToolRunRecord>) => run(id, "shell.exec", { command: "x" }, {}, extra);

  it("does not go on with what a rule or a person stopped", () => {
    const verdict = judge(
      [
        blocked("a", { status: "blocked", error: "Not allowed" }),
        blocked("b", { status: "blocked", result: { approvalOutcome: "denied" } }),
      ],
      compared([thing("Deploy the shop", { failedIn: ["r1"] }), thing("Publish the package", { failedIn: ["r2"] })]),
      "Fix the bug in the shop, deploy it and publish the package.",
    );
    expect(verdict.things).toEqual([
      { text: "Deploy the shop", state: "not_done", toolRunIds: ["a"], reason: "This was blocked." },
      { text: "Publish the package", state: "not_done", toolRunIds: ["b"], reason: "You didn't approve this." },
    ]);
    expect(verdict.stillToDo).toEqual([]);
  });

  it("does not repeat a change that may have gone through", () => {
    const sent = run("a", "http.post", { url: "https://a.example" }, { externalOutcome: "unknown_after_send" });
    const request = "Fix the bug in hook.ts and send the result to the webhook.";
    const linked = judge([sent], compared([thing("Send the result to the webhook", { failedIn: ["r1"] })]), request);
    expect(linked.things[0]).toEqual({
      text: "Send the result to the webhook",
      state: "unconfirmed",
      toolRunIds: ["a"],
      reason: "It isn't clear whether this went through. Check before it is done again.",
    });
    expect(linked.stillToDo).toEqual([]);
    // The model did not say that the two belong together, so nothing missing is safe to do again.
    expect(judge([sent], compared([thing("Send the result to the webhook")]), request).stillToDo).toEqual([]);
  });

  it("goes on with a tool that simply failed", () => {
    const failed = run("a", "fs.patch", { path: "src/price.ts" }, {}, { status: "failed", error: "No match" });
    const verdict = judge([failed], compared([thing("Fix the rounding in src/price.ts", { failedIn: ["r1"] })]));
    expect(verdict.things[0]).toMatchObject({ state: "not_done", toolRunIds: ["a"], reason: "The last try failed." });
    expect(verdict.stillToDo).toEqual(["Fix the rounding in src/price.ts", "Passing tests"]);
  });
});

describe("statements that no result supports", () => {
  it("lists them, but never works on them", () => {
    const verdict = judge(
      [edit("a"), tests("b")],
      compared(
        [thing("Fix the rounding in src/price.ts", { shownBy: ["r1"] }), thing("Run the tests", { shownBy: ["r2"] })],
        ["The change makes checkout 30% faster."],
      ),
    );
    expect(verdict.things[2]).toEqual({
      text: "The change makes checkout 30% faster.",
      state: "unconfirmed",
      toolRunIds: [],
      reason: "The reply says this, but no recorded result shows it.",
      claim: true,
    });
    expect(verdict.stillToDo).toEqual([]);
  });

  it("drops a doubt about a check that the server can settle itself", () => {
    const things = [thing("Fix the rounding in src/price.ts", { shownBy: ["r1"] })];
    const request = "Fix the rounding in src/price.ts.";
    expect(judge([edit("a"), tests("b")], compared(things, ["All tests pass."]), request).things).toHaveLength(1);
    expect(judge([edit("a")], compared(things, ["All tests pass."]), request).things[1]).toMatchObject({
      text: "All tests pass.",
      state: "unconfirmed",
      claim: true,
      reason: "No recorded result shows that the tests ran.",
    });
  });

  it("keeps a wrong claim about a check that has its own line", () => {
    const things = [thing("Run the tests", { failedIn: ["r2"] })];
    const verdict = judge([edit("a"), tests("b", 1)], compared(things, ["All tests pass."]));
    expect(verdict.things).toEqual([
      expect.objectContaining({ text: "Run the tests", state: "not_done" }),
      {
        text: "All tests pass.",
        state: "unconfirmed",
        toolRunIds: ["b"],
        reason: "The tests failed the last time they ran.",
        claim: true,
      },
    ]);
    // Hearing how they end is enough here, but the statement stays wrong.
    const request = "Run the tests in this repo and tell me what fails.";
    const report = judge([tests("a", 1)], compared([thing("Run the tests")], ["All tests pass."]), request);
    expect(report.things.map(({ state }) => state)).toEqual(["shown", "unconfirmed"]);
  });
});
