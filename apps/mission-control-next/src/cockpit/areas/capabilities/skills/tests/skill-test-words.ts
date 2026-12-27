import type { SkillTestOutcome, SkillTestsResponse } from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";

type Standing = Pick<SkillTestsResponse, "tests" | "results" | "run">;

const LONGEST_NAME = 60;
/** The longest title a conversation can have. */
const LONGEST_TITLE = 120;

/** The tests that the going run still has to answer. It skips one that was removed since. */
export function waitingTests({ tests, results, run }: Standing): string[] {
  if (run?.status !== "running") return [];
  return tests
    .map(({ testId }) => testId)
    .filter((testId) => run.testIds.includes(testId) && !results.some((result) => result.testId === testId));
}

/** How the tests stand: how many passed once any has a result, then whatever that leaves unsaid. */
export function testsStanding({ tests, results, run }: Standing): { passed?: string; rest: string[] } {
  const count = (outcome: SkillTestOutcome) => results.filter((result) => result.outcome === outcome).length;
  const unanswered = count("no_answer");
  const outdated = results.filter(({ changedSince }) => changedSince?.length).length;
  const open = tests.filter(({ testId }) => !results.some((result) => result.testId === testId));
  const cutShort = run?.status === "stopped" || run?.status === "interrupted";
  const undone = cutShort ? open.filter(({ testId }) => run.testIds.includes(testId)).length : 0;
  const neverRun = open.length - undone;
  if (!results.length && !undone) return { rest: [] };
  return {
    ...(results.length ? { passed: `${count("passed")} of ${plural(tests.length, "test")} passed.` } : {}),
    rest: [
      ...(outdated ? [`${plural(outdated, "result")} ${outdated === 1 ? "is" : "are"} from before a change.`] : []),
      ...(unanswered ? [`${plural(unanswered, "test")} got no answer.`] : []),
      ...(undone
        ? [
            `The run was ${run?.status === "stopped" ? "stopped" : "cut off"} before ${plural(undone, "test")} ${undone === 1 ? "was" : "were"} done.`,
          ]
        : []),
      ...(neverRun ? [`${plural(neverRun, "test")} ${neverRun === 1 ? "hasn't" : "haven't"} run yet.`] : []),
    ],
  };
}

/** One thing per line, each once. */
export function itemsFromText(text: string): string[] {
  return [...new Set(text.split(/[\r\n]+/u).map(oneLine))].filter(Boolean);
}

export function joinItems(items: readonly string[]): string {
  return items.join(items.some((item) => item.includes(",")) ? "; " : ", ");
}

/** Enough of a request to tell it from the others in a button's name. */
export function shortened(request: string, longest = LONGEST_NAME): string {
  const text = oneLine(request);
  return text.length > longest ? `${cut(text, longest - 1)}…` : text;
}

export function conversationTitle(skillName: string): string {
  return shortened(`Improve the skill ${skillName}`, LONGEST_TITLE);
}

/** What the person sends, once they have read it, to have a failed test looked into. At most `longest` characters. */
export function describeFixRequest(
  { skillName, request, missing }: { skillName: string; request: string; missing: readonly string[] },
  longest: number,
): string {
  const write = (asked: string, leftOut: string) =>
    [
      `Please improve the instructions of the skill "${oneLine(skillName)}".`,
      `I tested it with this request:\n${asked}`,
      `The answer left out:\n${leftOut}`,
      "Read the skill's instructions, then show me what to change in them so that answers stop leaving this out.",
    ].join("\n\n");
  const quote = request
    .split(/\r\n?|\n/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
  const list = missing.map((item) => `- ${oneLine(item)}`).join("\n");
  const leftOut = fitting(list, Math.max(longest / 2, longest - write(quote, "").length), "The list");
  return write(fitting(quote, longest - write("", leftOut).length, "The request"), leftOut);
}

/** The text, or as much of it as there is room for and that it goes on. */
function fitting(text: string, room: number, what: string): string {
  if (text.length <= room) return text;
  const note = `…\n\n(${what} goes on, but it is too long for this message.)`;
  return cut(text, Math.max(0, room - note.length)) + note;
}

/** The first `length` places of the text, or one fewer where that would leave half a character. */
function cut(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/u, "");
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}
