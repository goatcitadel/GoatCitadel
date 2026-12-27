import { describe, expect, it } from "vitest";
import type { ChatFinishedWorkThingRecord, ChatToolRunRecord } from "@goatcitadel/contracts";
import { readWorkResults } from "./chat-finished-work-results.js";
import {
  addAnswer,
  asksThePerson,
  broughtNewWork,
  buildGoOnMessages,
  joinAnswers,
  joinUnfinishedAnswer,
  recallComparison,
} from "./chat-finished-work-rounds.js";

let count = 0;
function run(
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
  extra: Partial<ChatToolRunRecord> = {},
): ChatToolRunRecord {
  count += 1;
  return {
    toolRunId: `run-${count}`,
    turnId: "turn-1",
    sessionId: "session-1",
    toolName,
    status: "executed",
    startedAt: "2026-12-26T00:00:00.000Z",
    finishedAt: "2026-12-26T00:00:01.000Z",
    args,
    ...(result ? { result } : {}),
    ...extra,
  };
}
const read = (path: string) => run("fs.read", { path }, { path, content: `Text of ${path}` });
const edit = (path: string) => run("fs.write", { path }, { path, bytesWritten: 10 });
const tests = (exitCode: number, stdout: string) =>
  run("shell.exec", { command: "pnpm test" }, { command: "pnpm test", exitCode, stdout, pid: ++count });
const testTool = (error: string) => run("tests.run", {}, undefined, { status: "failed", error });
const thing = (text: string, extra: Partial<ChatFinishedWorkThingRecord> = {}): ChatFinishedWorkThingRecord => ({
  text,
  state: "unconfirmed",
  toolRunIds: [],
  ...extra,
});

describe("which answer stays", () => {
  const first = "The rounding in src/price.ts is fixed. It rounded each line, and now it rounds the total.";

  it("takes a new answer that says nearly all of the earlier one again", () => {
    const second = `Prices are rounded once. ${first} All 12 tests pass.`;
    expect(joinAnswers(first, second)).toBe(second);
  });

  it("keeps the earlier answer in front of one that only adds something", () => {
    expect(joinAnswers(first, "The changelog has a new entry.")).toBe(`${first}\n\nThe changelog has a new entry.`);
  });

  it("never loses the only answer there is", () => {
    expect(joinAnswers(first, " ")).toBe(first);
    expect(joinAnswers("", first)).toBe(first);
    expect(joinAnswers(first, first)).toBe(first);
  });

  const asked = [
    thing("Fix the rounding in src/price.ts", { state: "shown" }),
    thing("Run the tests", { open: true }),
    thing("Add a line to the changelog", { open: true }),
  ];

  it("takes a shorter answer that covers everything again, so that no outdated statement stays", () => {
    const early =
      "I fixed the rounding in `src/price.ts`: it rounded every line item, so half cents were lost on larger orders. It now rounds the order total once. I haven't run the tests or touched the changelog yet, so let me know if you want me to do that next.";
    const late = "Done: the rounding fix is in, all 12 tests pass, and the changelog has a new line.";
    expect(joinAnswers(early, late, asked)).toBe(late);
  });

  it("keeps an answer in front of a new one that leaves out a thing it spoke of", () => {
    const early = "I fixed the rounding and wrote the changelog.";
    const late = "The rounding is fixed, and all 12 tests pass.";
    expect(joinAnswers(early, late, asked)).toBe(`${early}\n\n${late}`);
  });

  it("keeps an answer in front of a new one that leaves out a file which nobody asked about", () => {
    const early = "I fixed the rounding in src/price.ts. The same bug is in `src/tax.ts`, which I left alone.";
    const late = "The rounding bug in src/price.ts is fixed, and all 12 tests pass.";
    expect(joinAnswers(early, late, asked)).toBe(`${early}\n\n${late}`);
    const whole = `${late} The same bug is still in tax.ts.`;
    expect(joinAnswers(early, whole, asked)).toBe(whole);
  });

  it("puts the answer to a newer message behind it, even when nearly all of its words are the same", () => {
    const early = "I fixed the rounding in src/price.ts, e.g. for large orders. All 12 tests pass.";
    const late = "I fixed the rounding for large orders in src/tax.ts too. All 14 tests pass.";
    expect(addAnswer(early, late, asked)).toBe(`${early}\n\n**After more work:**\n\n${late}`);
  });

  it("says that the second one is newer when both speak of what was missing", () => {
    const early = `${first} I haven't run the tests yet.`;
    expect(joinAnswers(early, "All 12 tests pass.", asked)).toBe(
      `${early}\n\n**After more work:**\n\nAll 12 tests pass.`,
    );
    // One that adds something else needs no word about it.
    expect(joinAnswers(early, "The changelog has a new entry.", asked)).toBe(
      `${early}\n\nThe changelog has a new entry.`,
    );
  });

  it("does not give a long report up for a note about the same things", () => {
    const findings = Array.from({ length: 40 }, (_, index) => `Finding${index} concerns material${index * 7}.`);
    const report = `The pumps differ in price and in delivery time. ${findings.join(" ")}`;
    const pumps = [thing("Compare the pumps by price", { state: "shown" }), thing("Compare their delivery time")];
    const note = "I opened the shop again: the price of both pumps and their delivery time are the same.";
    expect(joinAnswers(report, note, pumps)).toContain(report);
  });
});

describe("what stays of an answer that was cut off", () => {
  const first =
    "The rounding in src/price.ts is fixed. It rounded each line of an order, so larger orders lost half cents, and now it rounds the total once. The change is small and touches no other file.";
  const second = `${first} All 12 tests pass, and the changelog names the fix.`;

  it.each([0.3, 0.5, 0.8])("keeps the whole earlier one when its new version ends after %f of it", (part) => {
    expect(joinUnfinishedAnswer(first, second.slice(0, Math.floor(first.length * part)))).toBe(first);
  });

  it("keeps a new version that got past the end of the earlier one", () => {
    expect(joinUnfinishedAnswer(first, second.slice(0, -10))).toBe(second.slice(0, -10));
  });

  it("puts what was added behind it, and loses neither", () => {
    expect(joinUnfinishedAnswer(first, "The rounding in src/tax.ts is fixed")).toBe(
      `${first}\n\nThe rounding in src/tax.ts is fixed`,
    );
    expect(joinUnfinishedAnswer(first, "The rounding in src/pri")).toBe(first);
    expect(joinUnfinishedAnswer(first, "The changelog names it now, and all 12 te")).toBe(
      `${first}\n\nThe changelog names it now, and all 12 te`,
    );
    expect(joinUnfinishedAnswer(first, " ")).toBe(first);
    expect(joinUnfinishedAnswer("", "All 12 te")).toBe("All 12 te");
  });
});

describe("whether a reply asks the person something", () => {
  it.each([
    "There are two date parsers in src/date.ts and src/time.ts. Which one do you want me to change?",
    "I found two of them.\n\n**Which one do you mean?**",
    'It says "Really delete it?"',
    "哪一个？",
    "أيهما تريد؟",
  ])("yes: %s", (answer) => expect(asksThePerson(answer)).toBe(true));

  it.each([
    "Fixed.",
    "Why did it fail? It rounded each line. Now it rounds the total.",
    "Which one is faster?\n\nThe second one is.",
    "Open https://a.example/search?",
    "",
  ])("no: %s", (answer) => expect(asksThePerson(answer)).toBe(false));
});

describe("whether more work brought something", () => {
  const brought = (before: ChatToolRunRecord[], since: ChatToolRunRecord[]) =>
    broughtNewWork(readWorkResults([...before, ...since]), before.length);

  it("counts a result that was not there yet", () => {
    expect(brought([edit("a.ts")], [tests(0, "12 passed")])).toBe(true);
    expect(brought([read("a.ts")], [read("b.ts")])).toBe(true);
  });

  it("does not count silence, a repeated result or a stopped call", () => {
    expect(brought([edit("a.ts")], [])).toBe(false);
    expect(brought([read("a.ts")], [read("a.ts")])).toBe(false);
    expect(brought([tests(1, "1 failed in 204 ms")], [tests(1, "1 failed in 198 ms")])).toBe(false);
    expect(brought([edit("a.ts")], [run("shell.exec", { command: "x" }, {}, { status: "blocked" })])).toBe(false);
    expect(brought([edit("a.ts")], [run("fs.patch", {}, undefined, { status: "failed", error: "No match" })])).toBe(
      false,
    );
  });

  it("counts a check that fails in another way, whichever tool ran it", () => {
    const failed = (what: string) =>
      testTool(`execution error: Command failed with exit code 1\nstdout: ${what} failed in 12 ms`);
    expect(brought([failed("price")], [failed("cart")])).toBe(true);
    expect(brought([failed("price")], [failed("price")])).toBe(false);
    expect(brought([edit("a.ts")], [testTool("spawn pnpm ENOENT")])).toBe(false);
  });
});

describe("what the last comparison is still worth after more work", () => {
  const change = edit("src/price.ts");
  const failed = run("fs.patch", { path: "src/util.ts" }, undefined, { status: "failed", error: "No match" });
  const last = {
    things: [
      thing("Fix the rounding", { state: "shown", toolRunIds: [change.toolRunId] }),
      thing("Explain the cause", { state: "in_reply" }),
      thing("Rename the helper", {
        state: "not_done",
        toolRunIds: [failed.toolRunId],
        reason: "No match.",
        open: true,
      }),
      thing("Passing tests", { reason: "No recorded result shows that the tests ran.", open: true }),
      thing("Twice as fast now.", { claim: true }),
    ],
    answer: "Fixed. Twice as fast now.",
    comparedResults: 2,
  };

  it("stays as it was when nothing new came", () => {
    const again = read("src/price.ts");
    const results = readWorkResults([change, failed, again]);
    expect(recallComparison(last, results, { answer: last.answer, broughtNew: false })).toEqual({
      things: [
        { thing: "Fix the rounding", shownBy: ["r1"], failedIn: [], inReply: false },
        { thing: "Explain the cause", shownBy: [], failedIn: [], inReply: true },
        {
          thing: "Rename the helper",
          shownBy: [],
          failedIn: [],
          inReply: false,
          before: { state: "not_done", toolRunIds: [failed.toolRunId], reason: "No match.", open: true },
        },
      ],
      // The server looks for its own findings again, so they are not part of the list.
      unsupported: ["Twice as fast now."],
    });
  });

  it("says that later work was not compared, and forgets failures it may have repaired", () => {
    const results = readWorkResults([change, failed, edit("src/util.ts")]);
    const recalled = recallComparison(last, results, { answer: "Another answer.", broughtNew: true });
    expect(recalled.things[2]).toEqual({
      thing: "Rename the helper",
      shownBy: [],
      failedIn: [],
      inReply: false,
      isOutdated: true,
    });
    expect(recalled.things[0]).toMatchObject({ shownBy: ["r1"] });
    // The new answer may not say it any more.
    expect(recalled.unsupported).toEqual([]);
  });

  it("links a stopped call to the only thing that was open", () => {
    const stopped = run("shell.exec", { command: "x" }, { approvalOutcome: "denied" }, { status: "blocked" });
    const results = readWorkResults([change, failed, stopped]);
    const oneOpen = { ...last, things: last.things.slice(0, 3) };
    const now = { answer: last.answer, broughtNew: false };
    expect(recallComparison(oneOpen, results, now).things[2]).toMatchObject({ failedIn: ["r3"] });
    expect(recallComparison(last, results, now).things[2]).toMatchObject({
      failedIn: [],
      before: { state: "not_done" },
    });
  });

  it("does not forget what a rule or a person stopped", () => {
    const refused = run("fs.delete", { path: "x" }, { approvalOutcome: "denied" }, { status: "blocked" });
    const before = { state: "not_done" as const, toolRunIds: [refused.toolRunId], reason: "You didn't approve this." };
    const things = [thing("Delete the old export", before)];
    const results = readWorkResults([refused, change]);
    const recalled = recallComparison({ things, answer: "x", comparedResults: 1 }, results, {
      answer: "x",
      broughtNew: true,
    });
    expect(recalled.things[0]?.before).toEqual(before);
  });
});

describe("what the model is told to go on with", () => {
  it("keeps the missing things apart from the instruction, as data", () => {
    const things = [
      { text: "Run the tests", state: "unconfirmed" as const, toolRunIds: [], reason: "They didn't run.", open: true },
    ];
    const [answer, instruction, data] = buildGoOnMessages("Fixed.", things);
    expect(answer).toEqual({ role: "assistant", content: "Fixed." });
    expect(instruction?.role).toBe("system");
    expect(instruction?.content).not.toContain("Run the tests");
    expect(data?.role).toBe("user");
    expect(JSON.parse(data?.content as string)).toEqual({
      stillToDo: [{ thing: "Run the tests", missing: "They didn't run." }],
    });
  });
});
