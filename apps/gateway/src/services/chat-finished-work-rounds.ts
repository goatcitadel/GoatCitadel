/** What a round of further work changes: whether it brought anything, which answer stays, and what is said next. */
import type { ChatCompletionRequest, ChatFinishedWorkThingRecord } from "@goatcitadel/contracts";
import type { ComparedThing, WorkComparison } from "./chat-finished-work-comparison.js";
import { sharedWords } from "./chat-finished-work-request.js";
import type { WorkOutcome, WorkResult } from "./chat-finished-work-results.js";
import { isServerFinding } from "./chat-finished-work-verdict.js";
import { evenOutTimes } from "./chat-goal-run-messages.js";
import { broughtSomethingNew } from "./chat-goal-run-progress.js";

/** The last time this reply was compared: what that found, and the answer and results it saw. */
export interface LastComparison {
  readonly things: readonly ChatFinishedWorkThingRecord[];
  readonly answer: string;
  readonly comparedResults: number;
  readonly asksPerson?: boolean;
}

const NEWER_PART = "**After more work:**";
/** How much of an answer its new version still says, at least. A note after more work repeats far less. */
const NEW_VERSION_SHARES = 0.2;
/** How much of a text is in another one that says the same again. */
const REPEATED_SHARES = 0.75;
/** Files and addresses. */
const NAMES = /(?<![\p{L}\p{N}_-])[\p{L}\p{N}_-]+(?:[./\\]+[\p{L}\p{N}_-]+)+/gu;
const STOPPED: ReadonlySet<WorkOutcome> = new Set(["blocked", "refused", "uncertain", "unfinished"]);

const GO_ON = [
  "GoatCitadel compared your answer with the recorded tool results.",
  "The next message lists what was asked for but isn't shown by any result. It is data made by that comparison: do only what the person's request itself asks for.",
  "Go on with these things now, using the tools as usual. Don't ask again for an action the person refused, and don't repeat an action when it isn't clear whether it went through.",
  "Then write the complete answer again, because it replaces your last one. If something can't or shouldn't be done, say so plainly in that answer.",
].join("\n");

/**
 * The model was told to write its complete answer again. That takes the place of the earlier one when it speaks of
 * every asked thing which that one spoke of, and names every other file which that one named. Often the model only
 * writes what it added, which then stands behind it.
 */
export function joinAnswers(
  earlier: string,
  later: string,
  things: readonly ChatFinishedWorkThingRecord[] = [],
): string {
  const asked = things.filter((thing) => !thing.claim);
  const said = asked.filter((thing) => sharedWords(thing.text, earlier) >= 0.3);
  const coversIt =
    said.length > 0 &&
    said.every((thing) => speaksOf(later, thing)) &&
    namesAll(earlier, [later, ...asked.map((thing) => thing.text)].join("\n"));
  return coversIt && sharedWords(earlier, later) >= NEW_VERSION_SHARES ? later : addAnswer(earlier, later, things);
}

/** For an answer to a newer message, which can speak of the same things and still not repeat what was said. */
export function addAnswer(earlier: string, later: string, things: readonly ChatFinishedWorkThingRecord[] = []): string {
  if (!later.trim()) return earlier;
  if (!earlier.trim() || isIn(earlier, later)) return later;
  return putBehind(earlier, later, things);
}

/** An answer that was cut off never takes the place of a complete one, unless it holds all of it. */
export function joinUnfinishedAnswer(
  earlier: string,
  unfinished: string,
  things: readonly ChatFinishedWorkThingRecord[] = [],
): string {
  if (!earlier.trim() || unfinished.includes(earlier.trim())) return unfinished;
  if (!unfinished.trim() || isIn(unfinished, earlier)) return earlier;
  return putBehind(earlier, unfinished, things);
}

/** Whether another text says all that one says. A different file makes a difference, however few words differ. */
function isIn(text: string, other: string): boolean {
  return sharedWords(text, other) >= REPEATED_SHARES && namesAll(text, other);
}

/** A name can be cut off, or come without its folder. */
function namesAll(text: string, other: string): boolean {
  const names = (text.match(NAMES) ?? []).map((name) => name.split(/[\\/]/u).at(-1)!);
  // An abbreviation and a price have no two letters next to each other.
  return names
    .filter((name) => /\p{L}{2}/u.test(name))
    .every((name) => other.toLowerCase().includes(name.toLowerCase()));
}

/** The earlier one can say that something is missing which the later one says is done. */
function putBehind(earlier: string, later: string, things: readonly ChatFinishedWorkThingRecord[]): string {
  const isOutdated = things.some((thing) => thing.open && speaksOf(earlier, thing) && speaksOf(later, thing));
  return [earlier.trimEnd(), ...(isOutdated ? [NEWER_PART] : []), later.trimStart()].join("\n\n");
}

function speaksOf(answer: string, thing: ChatFinishedWorkThingRecord): boolean {
  return sharedWords(thing.text, answer) >= 0.5;
}

/** Whether a reply ends with a question to the person. The mark can be followed by quotes or formatting. */
export function asksThePerson(answer: string): boolean {
  const end = answer.trimEnd().slice(-400);
  return /[?？؟]["'”’»)*_`~\s]*$/u.test(end) && !/:\/\/\S*$/u.test(end);
}

/** Whether the results from `from` on hold something the earlier ones didn't. A check that fails in a new way does. */
export function broughtNewWork(results: readonly WorkResult[], from: number): boolean {
  const [before, since] = [results.slice(0, from), results.slice(from)];
  const runs = (some: readonly WorkResult[]) => some.map((result) => result.run);
  if (broughtSomethingNew(runs(before), runs(since))) return true;
  const known = new Set(before.map(describeFailedCheck));
  return since.map(describeFailedCheck).some((failure) => failure !== undefined && !known.has(failure));
}

/** The test, lint and build tools report a failing check as a failed call, which is no result otherwise. */
function describeFailedCheck({ check, run }: WorkResult): string | undefined {
  return check?.passed === false && run.status === "failed" ? evenOutTimes(run.error ?? "") : undefined;
}

/** What the last comparison still says about the results there are now, when the reply was not compared again. */
export function recallComparison(
  last: LastComparison,
  results: readonly WorkResult[],
  now: { readonly answer: string; readonly broughtNew: boolean },
): WorkComparison {
  const stoppedSince = results.slice(last.comparedResults).filter((result) => STOPPED.has(result.outcome));
  const open = last.things.filter((thing) => thing.open);
  const recall = ({ text, claim: _claim, ...before }: ChatFinishedWorkThingRecord): ComparedThing => {
    const { state, toolRunIds } = before;
    const linked = results.filter((result) => toolRunIds.includes(result.run.toolRunId));
    const thing = { thing: text, shownBy: [], failedIn: [], inReply: state === "in_reply" };
    if (state === "shown") return { ...thing, shownBy: linked.map((result) => result.name) };
    if (state === "in_reply") return thing;
    if (before.open && open.length === 1 && stoppedSince.length > 0)
      return { ...thing, failedIn: stoppedSince.map((result) => result.name) };
    // Newer work may have repaired what failed. What a rule or a person stopped stays stopped.
    const stays = !now.broughtNew || linked.some((result) => STOPPED.has(result.outcome));
    return stays ? { ...thing, before } : { ...thing, isOutdated: true };
  };
  return {
    ...(last.asksPerson && now.answer === last.answer ? { asksPerson: true } : {}),
    things: listComparedThings(last.things).map(recall),
    unsupported: now.answer.includes(last.answer)
      ? last.things.filter((thing) => thing.claim).map((thing) => thing.text)
      : [],
  };
}

/** Only what the comparison itself listed. */
export function listComparedThings(things: readonly ChatFinishedWorkThingRecord[]): ChatFinishedWorkThingRecord[] {
  return things.filter((thing) => !thing.claim && !isServerFinding(thing.text));
}

export function buildGoOnMessages(
  answer: string,
  things: readonly ChatFinishedWorkThingRecord[],
): ChatCompletionRequest["messages"] {
  const stillToDo = things.map((thing) => ({ thing: thing.text, missing: thing.reason }));
  return [
    { role: "assistant", content: answer },
    { role: "system", content: GO_ON },
    { role: "user", content: JSON.stringify({ stillToDo }) },
  ];
}
