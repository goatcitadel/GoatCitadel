/**
 * "Check finished work": when a reply that did a task gives its final answer, the work is compared once with what was
 * asked and with what the tools returned, and the reply goes on with what is missing while that brings something new.
 * It compares with recorded results. It does not prove that the work is correct, and what it finds never changes how
 * the reply ended.
 */
import type {
  ChatCompletionRequest,
  ChatFinishedWorkRecord,
  ChatFinishedWorkThingRecord,
  ChatToolRunRecord,
} from "@goatcitadel/contracts";
import { isAuthoritativeModelUsageAccountingError, logger } from "@goatcitadel/gateway-core";
import { buildComparisonMessages, readComparison, type WorkComparison } from "./chat-finished-work-comparison.js";
import { isCheckedReply, type CheckedReplyDeps, type CheckedReplyFields } from "./chat-finished-work-eligibility.js";
import {
  askedByContinue,
  finishedWorkTask,
  onlyRulesOut,
  originIn,
  type FinishedWorkTask,
  type ThingOrigin,
} from "./chat-finished-work-request.js";
import { readWorkResults, type WorkResult } from "./chat-finished-work-results.js";
import {
  addAnswer,
  asksThePerson,
  broughtNewWork,
  buildGoOnMessages,
  joinAnswers,
  joinUnfinishedAnswer,
  listComparedThings,
  recallComparison,
  type LastComparison,
} from "./chat-finished-work-rounds.js";
import { isServerFinding, judgeFinishedWork } from "./chat-finished-work-verdict.js";

const log = logger.child("chat-finished-work");

/** After a wait the conversation is built again without that message, so this doesn't ask to answer it. */
const WENT_ON_FOR_A_MESSAGE =
  "The person sent another message after this answer, and what follows was done for it. Your answer above stays in the reply, so write only what is new.";

export interface FinishedWorkReply extends CheckedReplyFields {
  /** The request, followed by the person's answers to questions that this reply waited for. */
  readonly content: string;
  /** The request alone. */
  readonly capabilityProfileContent?: string;
  readonly signal?: AbortSignal;
}

/** What the limits of the reply leave room for. */
export interface FinishedWorkRoom {
  /** The comparison, which is one call without tools. */
  readonly mayAsk: boolean;
  /** Another step of the reply. */
  readonly mayGoOn: boolean;
  /** Tools in that step. */
  readonly hasTools: boolean;
}

export interface FinishedWorkRound {
  readonly answer: string;
  readonly toolRuns: readonly ChatToolRunRecord[];
  /** What the person sent while the reply was running, as the model got it. */
  readonly steers: ChatCompletionRequest["messages"];
  /** Whether the loop can take another step after this answer. */
  readonly canGoOn: boolean;
  /** One call without tools to the model that wrote the answer. */
  readonly complete: (messages: ChatCompletionRequest["messages"], logicalCall: string) => Promise<string>;
  /** Takes what the person sent since that answer. */
  readonly readNewInput: () => Promise<ChatCompletionRequest["messages"]>;
  readonly readRoom: () => Promise<FinishedWorkRoom>;
  readonly roomChars: () => number;
}

export interface FinishedWorkEnd {
  readonly toolRuns: readonly ChatToolRunRecord[];
  readonly steers?: ChatCompletionRequest["messages"];
  /** The reply waits for the person and isn't over. */
  readonly waiting: boolean;
  /** The final text of a reply that is over. */
  readonly answer?: string;
}

/** The state of one run of a reply's loop. A reply that is not checked keeps its answer and makes no call. */
export class FinishedWorkCheck {
  /** The complete answer so far. A later one takes its place only when it covers it. */
  public answer: string;
  /** How many results there were when that answer was given. */
  public seenResults: number;
  /** What the model gets when the reply goes on, undefined when it ends. */
  public next: ChatCompletionRequest["messages"] | undefined;
  /** The reply goes on after a complete answer, and no new answer was accepted yet. */
  public goesOn: boolean;
  private readonly request: string;
  private readonly task: FinishedWorkTask | undefined;
  /** What this reply waited for: the model's questions with the person's answers. */
  private readonly questions: string;
  private readonly recorded: readonly ChatFinishedWorkThingRecord[];
  private steers: readonly string[] = [];
  /** What was listed so far. */
  private things: readonly ChatFinishedWorkThingRecord[];
  /** Forgotten when the person asks for more, because it says nothing about that. */
  private last: LastComparison | undefined;
  private isChecked: boolean;
  private eligible: Promise<boolean> | undefined;
  private calls = 0;

  public constructor(
    private readonly deps: CheckedReplyDeps,
    private readonly reply: FinishedWorkReply,
    /** What this reply recorded before it waited for a person. */
    recorded?: ChatFinishedWorkRecord,
    /** How the answer looks to the person, who gets it from the record while the reply waits or when it is stopped. */
    private readonly present: (answer: string) => string = (answer) => answer,
  ) {
    const content = reply.content.trim();
    this.request = (reply.capabilityProfileContent ?? content).trim();
    this.task = finishedWorkTask(this.request);
    this.questions = content.startsWith(this.request) ? content.slice(this.request.length).trim() : "";
    const earlier = recorded?.earlier;
    this.recorded = recorded?.things ?? [];
    this.things = this.recorded;
    this.last = earlier && recorded?.comparison === "made" ? { things: this.recorded, ...earlier } : undefined;
    this.answer = earlier?.answer ?? "";
    this.seenResults = earlier?.comparedResults ?? 0;
    this.goesOn = earlier !== undefined;
    this.isChecked = earlier !== undefined;
  }

  /** Yields what the reply does meanwhile. After it, `answer` and `next` say how the reply goes on or ends. */
  public async *check(round: FinishedWorkRound): AsyncGenerator<ChatFinishedWorkRecord> {
    const { goesOn: wentOn, calls } = this;
    this.goesOn = false;
    this.next = undefined;
    this.answer = this.join(round.answer);
    yield* this.attempt(this.compareRound(round, wentOn));
    // The comparison took a while, and nothing read what the person sent in that time.
    if (this.calls > calls && !this.next) yield* this.attempt(this.takeNewInput(round));
  }

  /** The answer is there already. Not being able to compare it changes nothing about it. */
  private async *attempt(steps: AsyncGenerator<ChatFinishedWorkRecord>): AsyncGenerator<ChatFinishedWorkRecord> {
    try {
      yield* steps;
    } catch (error) {
      if (endsTheReply(error, this.reply.signal)) throw error;
      this.logFailure(error);
    }
  }

  private async *compareRound(round: FinishedWorkRound, wentOn: boolean): AsyncGenerator<ChatFinishedWorkRecord> {
    if (!this.task || !(await this.isEligible(round.toolRuns))) return;
    this.isChecked = true;
    this.readSteers(round.steers);
    const results = readWorkResults(round.toolRuns);
    const before = this.last;
    if (wentOn && before && !broughtNewWork(results, before.comparedResults)) return;
    if (!(await round.readRoom()).mayAsk) return;
    this.seenResults = results.length;
    yield { phase: "checking", things: [], earlier: this.saveAnswer() };
    const comparison = await this.compare(round, this.task, results);
    if (!comparison) return;
    const { asksPerson } = comparison;
    this.things = this.judge(this.task, results, comparison);
    this.last = { things: this.things, answer: this.answer, comparedResults: results.length, asksPerson };
    const open = this.things.filter((thing) => thing.open);
    if (open.length === 0 || !round.canGoOn) return;
    if (wentOn && before && settledNothing(before, open, results)) return;
    const room = await round.readRoom();
    if (room.mayGoOn && room.hasTools) yield this.goOnWith(buildGoOnMessages(this.answer, open));
  }

  private async *takeNewInput(round: FinishedWorkRound): AsyncGenerator<ChatFinishedWorkRecord> {
    if (!round.canGoOn || !(await round.readRoom()).mayGoOn) return;
    const input = await round.readNewInput();
    if (input.length === 0) return;
    this.last = undefined;
    yield this.goOnWith([{ role: "assistant", content: this.answer }, ...input]);
  }

  private goOnWith(next: ChatCompletionRequest["messages"]): ChatFinishedWorkRecord {
    this.goesOn = true;
    this.next = next;
    return this.describeFurtherWork();
  }

  private describeFurtherWork(): ChatFinishedWorkRecord {
    return {
      phase: "continuing",
      comparison: this.last ? "made" : "unavailable",
      things: [...this.things],
      earlier: this.saveAnswer(),
    };
  }

  /** The complete answer goes with every record of a running reply, so that no wait, stop or restart loses it. */
  private saveAnswer(): ChatFinishedWorkRecord["earlier"] {
    return { answer: this.present(this.answer), comparedResults: this.seenResults };
  }

  /** For a run that goes on after a wait: what the model had before it, which its history doesn't hold. */
  public describeSoFar(): ChatCompletionRequest["messages"] {
    if (!this.goesOn) return [];
    const open = this.last ? this.things.filter((thing) => thing.open) : [];
    if (open.length > 0) return buildGoOnMessages(this.answer, open);
    return [
      { role: "assistant", content: this.answer },
      { role: "system", content: WENT_ON_FOR_A_MESSAGE },
    ];
  }

  /** For further work that ended without an accepted answer, whatever ended it. */
  public keepAnswer(text: string, isCutOff = false): string {
    this.answer = isCutOff ? joinUnfinishedAnswer(this.answer, markCutOff(text), this.things) : this.join(text);
    return this.answer;
  }

  /** Without a comparison, the reply went on because of a newer message. */
  private join(later: string): string {
    return (this.last ? joinAnswers : addAnswer)(this.answer, later, this.things);
  }

  /** What stays recorded with the reply; undefined for one that was not checked. */
  public finish(end: FinishedWorkEnd): ChatFinishedWorkRecord | undefined {
    try {
      return this.describeEnd(end);
    } catch (error) {
      this.logFailure(error);
      return undefined;
    }
  }

  private describeEnd(end: FinishedWorkEnd): ChatFinishedWorkRecord | undefined {
    const { toolRuns, steers = [], waiting, answer } = end;
    if (!this.isChecked || !this.task) return undefined;
    this.readSteers(steers);
    if (waiting) return this.goesOn ? this.describeFurtherWork() : undefined;
    const results = readWorkResults(toolRuns);
    const finished = {
      phase: "finished" as const,
      ...(answer ? { earlier: { answer, comparedResults: this.seenResults } } : {}),
    };
    if (!this.last) return { ...finished, comparison: "unavailable", things: this.judge(this.task, results) };
    const broughtNew = broughtNewWork(results, this.last.comparedResults);
    const recalled = recallComparison(this.last, results, { answer: this.answer, broughtNew });
    return { ...finished, comparison: "made", things: this.judge(this.task, results, recalled) };
  }

  /** Only what the person asked for in these words is open. A reply that asks them something is over until they answer. */
  private judge(
    task: FinishedWorkTask,
    results: readonly WorkResult[],
    comparison?: WorkComparison,
  ): ChatFinishedWorkThingRecord[] {
    const request = this.ownWords();
    const originOf = this.readOrigins();
    const waits = comparison?.asksPerson || asksThePerson(this.answer);
    return judgeFinishedWork({ request, task, results, ...(comparison ? { comparison } : {}) }).map(
      ({ open, ...thing }) => {
        if (!open) return thing;
        if (waits) return thing.toolRunIds.length > 0 ? thing : { text: thing.text, state: "waiting", toolRunIds: [] };
        return isServerFinding(thing.text) || originOf(thing.text) === "quoted" ? { ...thing, open } : thing;
      },
    );
  }

  private logFailure(error: unknown): void {
    const { sessionId, turnId } = this.reply;
    log.warn("a finished reply could not be compared with its request", {
      sessionId,
      turnId,
      error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
    });
  }

  private async isEligible(toolRuns: readonly ChatToolRunRecord[]): Promise<boolean> {
    if (!toolRuns.some((run) => run.status === "executed" || run.status === "failed")) return false;
    this.eligible ??= isCheckedReply(this.deps, this.reply);
    return await this.eligible;
  }

  private async compare(
    round: FinishedWorkRound,
    task: FinishedWorkTask,
    results: readonly WorkResult[],
  ): Promise<WorkComparison | undefined> {
    const listed = this.last && listComparedThings(this.last.things).map((thing) => thing.text);
    const known = listed?.length ? listed : undefined;
    const messages = buildComparisonMessages({
      task,
      request: askedByContinue(this.request) ?? this.request,
      additions: [this.questions, ...this.steers].filter(Boolean),
      answer: this.answer,
      results,
      ...(known ? { things: known } : {}),
      roomChars: round.roomChars(),
    });
    this.calls += 1;
    const comparison = readComparison(await round.complete(messages, `finished-work:${this.calls}`), known);
    if (!comparison) return undefined;
    const [originOf, originInAnswer] = [this.readOrigins(), originIn(this.answer)];
    const things = comparison.things.filter(({ thing }) => !onlyRulesOut(thing) && originOf(thing) !== "foreign");
    const unsupported = comparison.unsupported.filter((claim) => originInAnswer(claim) !== "foreign");
    return things.length > 0 ? { ...comparison, things, unsupported } : undefined;
  }

  /** What the last comparison found doesn't cover what the person asked for since. */
  private readSteers(steers: ChatCompletionRequest["messages"]): void {
    const sent = steers.flatMap(({ content }) =>
      typeof content === "string" ? [content.replace(/^\[Steer\]\s*/u, "")] : [],
    );
    if (sent.length <= this.steers.length) return;
    this.steers = sent;
    this.last = undefined;
  }

  private ownWords(): string {
    return [this.request, readOwnAnswer(this.questions), ...this.steers].filter(Boolean).join("\n");
  }

  private readOrigins(): (thing: string) => ThingOrigin {
    const [inOwnWords, inQuestions] = [originIn(this.ownWords()), originIn(this.questions)];
    return (thing) => {
      const origin = inOwnWords(thing);
      if (origin !== "foreign") return origin;
      // A message sent before a wait is not given to this run again. What was open then was a quote from it.
      const before = this.recorded.find(({ text }) => text === thing);
      if (before) return before.open ? "quoted" : "reworded";
      return inQuestions(thing) === "foreign" ? "foreign" : "reworded";
    };
  }
}

/** The reply counts as complete, so only its text can show that the last part ends too early. */
const markCutOff = (text: string): string => (text.trim() ? `${text.trimEnd()}…` : "");

/** The questions are the model's words. With several of them, a text can't show for certain where an answer begins. */
function readOwnAnswer(questions: string): string {
  const parts = questions.split(/^Answer: /mu);
  return parts.length === 2 ? parts[1]!.split(/^Option detail: /mu)[0]!.trim() : "";
}

/** The same things are still open and no file changed. Asking for them again would only repeat that round. */
function settledNothing(
  before: LastComparison,
  open: readonly ChatFinishedWorkThingRecord[],
  results: readonly WorkResult[],
): boolean {
  const names = (things: readonly ChatFinishedWorkThingRecord[]) => things.map((thing) => thing.text).join("\n");
  return (
    results.slice(before.comparedResults).every((result) => result.changes === "none") &&
    names(before.things.filter((thing) => thing.open)) === names(open)
  );
}

/** A stop, or a call whose cost could not be recorded. */
function endsTheReply(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAuthoritativeModelUsageAccountingError(error)) return true;
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  return name === "AbortError" || name === "ChatTurnCancelledError" || code === "TURN_CANCELLED";
}
