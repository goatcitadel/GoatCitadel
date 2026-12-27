/**
 * The server's own rules for what the recorded results of a reply show. The model's comparison only points at
 * results; a result it names counts when it exists, worked, and can show the thing at all. These rules only take a
 * "shown" away. That something is not done is for the comparison to say and for a recorded result to confirm.
 */
import type { ChatFinishedWorkThingRecord } from "@goatcitadel/contracts";
import { baseName, copiesFiles, coversEarlierCheck, type WorkCheckKind } from "./chat-finished-work-commands.js";
import type { ComparedThing, ThingJudgement, WorkComparison } from "./chat-finished-work-comparison.js";
import {
  acceptsFailedRun,
  askedCheck,
  askedCheckIn,
  askedChecks,
  asksForChange,
  asksToTakeAway,
  requestedFiles,
  SOURCES_FINDING,
  withoutCondition,
  type FinishedWorkTask,
} from "./chat-finished-work-request.js";
import type { WorkOutcome, WorkResult } from "./chat-finished-work-results.js";

export interface FinishedWorkFacts {
  readonly request: string;
  readonly task: FinishedWorkTask;
  readonly results: readonly WorkResult[];
  readonly comparison?: WorkComparison;
}

/** What the words of the whole request ask for. */
interface Asked {
  readonly checkOf: (thing: string) => WorkCheckKind | undefined;
  readonly files: readonly string[];
}

/** What the words of one thing ask for, and the results that the comparison links to it. */
interface ReadThing {
  readonly wantsChange: boolean;
  readonly check: WorkCheckKind | undefined;
  /** The check itself was to be repaired: it is more than a condition, and it failed before. */
  readonly repairsCheck: boolean;
  readonly files: readonly string[];
  /** Named as showing it, and worked at least in part. */
  readonly worked: readonly WorkResult[];
  /** Those of them that can show it at all. */
  readonly showing: readonly WorkResult[];
  /** Named as failed, or named as showing it although they didn't work. */
  readonly failed: readonly WorkResult[];
}

interface CheckRun {
  readonly index: number;
  readonly result: WorkResult;
  readonly passed: boolean | undefined;
  readonly scope: readonly string[];
}

const CHECKS: Readonly<Record<WorkCheckKind, { title: string; subject: string; pronoun: string }>> = {
  tests: { title: "Passing tests", subject: "the tests", pronoun: "they" },
  lint: { title: "Passing lint check", subject: "the lint check", pronoun: "it" },
  types: { title: "Passing type check", subject: "the type check", pronoun: "it" },
  build: { title: "Working build", subject: "the build", pronoun: "it" },
};
const CHECK_KINDS = Object.keys(CHECKS) as WorkCheckKind[];
const NOT_COMPARED_AGAIN = "This wasn't compared again after the last work.";
const FILE_FINDING = "A file named ";
const MAKES_ITS_OWN_FILE_NAME = /^(?:documents|presentations|artifacts)\./u;

interface Ending {
  readonly state: "not_done" | "unconfirmed";
  readonly reason: string;
  /** For one part of a thing whose other part a result shows. */
  readonly ofPart: string;
  /** Trying again is safe. */
  readonly open?: true;
}
/** How a thing ended whose results did not simply work, the one that matters most first. */
const ENDINGS: readonly (readonly [WorkOutcome, Ending])[] = [
  [
    "uncertain",
    {
      state: "unconfirmed",
      reason: "It isn't clear whether this went through. Check before it is done again.",
      ofPart: "It isn't clear whether part of this went through. Check before it is done again.",
    },
  ],
  ["refused", { state: "not_done", reason: "You didn't approve this.", ofPart: "You didn't approve part of this." }],
  ["blocked", { state: "not_done", reason: "This was blocked.", ofPart: "Part of this was blocked." }],
  [
    "unfinished",
    {
      state: "unconfirmed",
      reason: "This was still running when the reply ended.",
      ofPart: "Part of this was still running when the reply ended.",
    },
  ],
  ["failed", { state: "not_done", reason: "The last try failed.", ofPart: "Part of this failed.", open: true }],
  [
    "partly",
    { state: "unconfirmed", reason: "Only part of this was done.", ofPart: "Only part of this was done.", open: true },
  ],
  // The comparison read a failure in a result that ended well.
  [
    "worked",
    {
      state: "unconfirmed",
      reason: "It isn't clear that this worked.",
      ofPart: "It isn't clear that all of this worked.",
      open: true,
    },
  ],
];

export function judgeFinishedWork(facts: FinishedWorkFacts): ChatFinishedWorkThingRecord[] {
  const compared = facts.comparison?.things ?? [];
  const asked: Asked = { checkOf: askedCheckIn(facts.request), files: requestedFiles(facts.request) };
  const judged = compared.map((thing) => ({ text: thing.thing, ...judgeThing(thing, facts, asked) }));
  const judgedChecks = compared.flatMap((thing) => asked.checkOf(thing.thing) ?? []);
  const found = [...findChecks(facts, judgedChecks), ...findFiles(facts, asked), ...findSources(facts)];
  return [...judged, ...found, ...findClaims(facts)].map(withoutUndefined);
}

function judgeThing(thing: ComparedThing, facts: FinishedWorkFacts, asked: Asked): ThingJudgement {
  const { results, request } = facts;
  const mayGoOn = !hasUnclearResult(facts);
  if (thing.before) return { ...thing.before, open: thing.before.open && mayGoOn };
  const read = readThing(thing, facts, asked);
  const { wantsChange, check, files, worked, showing } = read;
  if (thing.inReply && showing.length === 0 && !wantsChange && !check && files.length === 0)
    return { state: "in_reply", toolRunIds: [] };
  const ending = judgeFailedPart(read, results);
  if (ending) return ending;
  const conditions = judgeConditions(read, facts);
  const unmet = conditions.find(({ state }) => state !== "shown");
  const own = wantsChange || conditions.length === 0 ? showing.map(idOf) : [];
  const ids = [...own, ...(unmet ? [unmet] : conditions).flatMap(({ toolRunIds }) => toolRunIds)];
  const toolRunIds = results.map(idOf).filter((id) => ids.includes(id));
  if (unmet) return { ...unmet, toolRunIds };
  const needsOwn = conditions.length === 0 || (check !== undefined && wantsChange && !read.repairsCheck);
  if (needsOwn && showing.length === 0) {
    const missing = thing.isOutdated ? NOT_COMPARED_AGAIN : "No recorded result shows this.";
    return { state: "unconfirmed", toolRunIds: [], reason: missing, open: mayGoOn };
  }
  const { reason } = conditions.find((condition) => condition.reason) ?? {};
  if (worked.length > 0 || (check && acceptsFailedRun(check, request))) return { state: "shown", toolRunIds, reason };
  const seen = check ? `${startSentence(CHECKS[check].subject)} passed` : `${files[0]} was written`;
  return {
    state: "unconfirmed",
    toolRunIds,
    reason: `${seen}, but it isn't clear that this covers what you asked for.`,
  };
}

function readThing(thing: ComparedThing, { results, task }: FinishedWorkFacts, asked: Asked): ReadThing {
  const text = withoutCondition(thing.thing);
  const wantsChange = asksForChange(text);
  const check = asked.checkOf(thing.thing);
  const named = results.filter((result) => thing.shownBy.includes(result.name));
  const worked = named.filter(({ outcome }) => outcome === "worked" || outcome === "partly");
  const failed = results.filter(
    (result) =>
      (thing.failedIn.includes(result.name) && !isAnswer(result)) ||
      (named.includes(result) && !worked.includes(result)),
  );
  const canShow = (result: WorkResult) =>
    !result.onlyLooks || (!wantsChange && (task === "coding" || result.openedSource));
  return {
    wantsChange,
    check,
    repairsCheck:
      asked.checkOf(text) === check &&
      results.some((result) => isRunOf(check, result) && result.check?.passed === false),
    files: asked.files.filter((name) => includesName(thing.thing, name)),
    worked,
    showing: worked.filter((result) => !failed.includes(result) && canShow(result)),
    failed,
  };
}

/** A result that failed can't stand next to one that shows the thing, unless a later one repaired exactly that. */
function judgeFailedPart(read: ReadThing, results: readonly WorkResult[]): ThingJudgement | undefined {
  const { check, failed, showing } = read;
  const left = failed.filter((result) => !isRunOf(check, result) && !workedLater(result, results));
  const isShown = showing.some(({ outcome }) => outcome === "worked");
  return describeEnding([...left, ...(isShown ? [] : showing)], isShown);
}

function describeEnding(results: readonly WorkResult[], isPart: boolean): ThingJudgement | undefined {
  const [outcome, ending] = ENDINGS.find(([one]) => results.some((result) => result.outcome === one)) ?? [];
  if (!ending) return undefined;
  return {
    state: isPart ? "unconfirmed" : ending.state,
    toolRunIds: results.filter((result) => result.outcome === outcome).map(idOf),
    reason: isPart ? ending.ofPart : ending.reason,
    open: ending.open,
  };
}

/** What has to be true as well, whatever the comparison found for the rest of the thing. */
function judgeConditions(read: ReadThing, { results, request }: FinishedWorkFacts): ThingJudgement[] {
  const { wantsChange, check, files, worked, showing, failed } = read;
  // A command that nothing here knows can be the change or the check, but not both.
  const change = wantsChange ? (showing.find((result) => !result.unknownCommand) ?? showing[0]) : undefined;
  const named = worked.filter((result) => result !== change);
  const accepts = check !== undefined && acceptsFailedRun(check, request);
  return [
    ...(check ? [judgeCheck(check, results, { accepts, named, failed })] : []),
    ...files.map((name) => judgeFile(name, results, request)),
  ];
}

const isRunOf = (check: WorkCheckKind | undefined, result: WorkResult): boolean =>
  check !== undefined && result.wantedChecks.includes(check);

/** A search that found nothing ends with an exit code that a comparing model can take for a failure. */
const isAnswer = ({ outcome, run }: WorkResult): boolean => outcome === "worked" && Boolean(run.result?.exitCode);

/** A later try at the same worked, so this one no longer counts against the thing. */
function workedLater(result: WorkResult, results: readonly WorkResult[]): boolean {
  const { outcome, wantedChecks, onlyLooks, check } = result;
  // Only the very same call makes up for one that was stopped, or that may have gone through.
  const isSameCall = outcome !== "failed" && outcome !== "worked" && outcome !== "unfinished";
  const placeOf = ({ run }: WorkResult): string => {
    const { args = {}, toolName } = run;
    const command = toolName === "shell.background_output" ? run.result?.command : args.command;
    const place = isSameCall ? undefined : (args.path ?? args.url ?? args.note ?? command);
    return JSON.stringify(place ?? [toolName, args]);
  };
  return results.slice(results.indexOf(result) + 1).some((later) => {
    if (later.outcome === "worked" && later.onlyLooks === onlyLooks && placeOf(later) === placeOf(result)) return true;
    return (
      wantedChecks.length > 0 &&
      later.check?.passed === true &&
      wantedChecks.every((kind) => later.check?.kinds.includes(kind)) &&
      coversEarlierCheck(later.check.scope, check?.scope ?? [])
    );
  });
}

/** Whether the server added this to the list by itself, as it does again each time it looks. */
export function isServerFinding(text: string): boolean {
  return (
    text === SOURCES_FINDING || text.startsWith(FILE_FINDING) || CHECK_KINDS.some((kind) => CHECKS[kind].title === text)
  );
}

/** A refused or half-known action that belongs to no thing could be any of them, so none is safe to do again. */
function hasUnclearResult({ results, comparison }: FinishedWorkFacts): boolean {
  const linked = new Set(
    comparison?.things.flatMap(({ shownBy, failedIn, before }) => [
      ...shownBy,
      ...failedIn,
      ...(before?.toolRunIds ?? []),
    ]),
  );
  return results.some(
    (result) =>
      (result.outcome === "uncertain" || result.outcome === "refused") &&
      !linked.has(result.name) &&
      !linked.has(idOf(result)),
  );
}

interface CheckFacts {
  /** A run that failed is an answer too. */
  readonly accepts: boolean;
  /** Results that the comparison names for the thing, and those that it says failed. */
  readonly named?: readonly WorkResult[];
  readonly failed?: readonly WorkResult[];
}

/** Either shown or unconfirmed, and not done only when the comparison names the very run that failed last. */
function judgeCheck(kind: WorkCheckKind, results: readonly WorkResult[], facts: CheckFacts): ThingJudgement {
  const { named = [], failed = [] } = facts;
  const { subject, pronoun } = CHECKS[kind];
  const Subject = startSentence(subject);
  const newestFirst = readRuns(kind, results, named).reverse();
  const doubt = (reason: string, run?: CheckRun): ThingJudgement => ({
    state: "unconfirmed",
    toolRunIds: run ? [idOf(run.result)] : [],
    reason,
    open: true,
  });
  const lastRun = newestFirst[0];
  if (!lastRun)
    return judgeStoppedCheck(kind, results, failed) ?? doubt(`No recorded result shows that ${subject} ran.`);
  const ended = facts.accepts ? newestFirst.find((run) => run.passed !== undefined) : undefined;
  if (ended) return { state: "shown", toolRunIds: [idOf(ended.result)] };
  const lastChange = results.map((result) => result.changes).lastIndexOf("files");
  const isOutdated = (run: CheckRun) =>
    lastChange > run.index || (lastChange === run.index && run.result.changesAfterCheck);
  const passing = newestFirst.find((run) => run.passed);
  const failing = newestFirst.find((run) => run.passed === false && !isRepeated(run, newestFirst));
  if (passing && !failing && !isOutdated(passing)) {
    const unclear = results.slice(passing.index + 1).some((result) => result.changes === "maybe");
    return {
      state: "shown",
      toolRunIds: [idOf(passing.result)],
      ...(unclear ? { reason: "Another command ran after it and may have changed files." } : {}),
    };
  }
  if (lastRun.passed === undefined)
    return doubt(`The recorded output doesn't show whether ${subject} passed.`, lastRun);
  if (!failing) return doubt(`${Subject} passed before the last file change, not after it.`, passing);
  if (failing !== lastRun) return doubt(`${Subject} failed in an earlier run that wasn't repeated.`, failing);
  if (isOutdated(failing)) return doubt(`${Subject} failed and didn't run again after the last file change.`, failing);
  const state = failed.includes(failing.result) ? "not_done" : "unconfirmed";
  return { ...doubt(`${Subject} failed the last time ${pronoun} ran.`, failing), state };
}

function readRuns(kind: WorkCheckKind, results: readonly WorkResult[], named: readonly WorkResult[]): CheckRun[] {
  return results.flatMap((result, index): CheckRun[] => {
    const { check } = result;
    if (check?.kinds.includes(kind)) return [{ index, result, passed: check.passed, scope: check.scope }];
    return result.unknownCommand && result.outcome === "worked" && named.includes(result)
      ? [{ index, result, passed: true, scope: [] }]
      : [];
  });
}

function isRepeated(run: CheckRun, runs: readonly CheckRun[]): boolean {
  return runs.some(
    (later) => later.index > run.index && later.passed === true && coversEarlierCheck(later.scope, run.scope),
  );
}

function judgeStoppedCheck(
  kind: WorkCheckKind,
  results: readonly WorkResult[],
  failed: readonly WorkResult[],
): ThingJudgement | undefined {
  const stopped = results.filter((result) => isRunOf(kind, result) && result.outcome !== "worked").slice(-1);
  const ending = describeEnding(stopped, false);
  return ending && !stopped.some((result) => failed.includes(result)) ? { ...ending, state: "unconfirmed" } : ending;
}

/** Either shown or unconfirmed. */
function judgeFile(name: string, results: readonly WorkResult[], request: string): ThingJudgement {
  const last = results
    .filter((result) => !result.onlyLooks && !takesFileAway(result, name) && writesFile(result, name))
    .at(-1);
  if (!last) return { state: "unconfirmed", toolRunIds: [], reason: `No recorded result wrote ${name}.`, open: true };
  const gone = asksToTakeAway(request, name) ? undefined : findRemoval(name, results, results.indexOf(last));
  if (gone) {
    const reason = `${name} was moved or deleted later.`;
    return { state: "unconfirmed", toolRunIds: [idOf(gone)], reason, open: true };
  }
  if (last.outcome === "worked") return { state: "shown", toolRunIds: [idOf(last)] };
  return { ...describeEnding([last], false)!, state: "unconfirmed" };
}

/**
 * The result that took the file away for good. Chat works again on what is gone, so in doubt it is still there: another
 * folder may hold one of the same name, and an unknown command may have made it again.
 */
function findRemoval(name: string, results: readonly WorkResult[], written: number): WorkResult | undefined {
  const at = results.findIndex(
    (result, index) => index > written && result.outcome === "worked" && takesFileAway(result, name),
  );
  const gone = results[at];
  if (!gone) return undefined;
  const mayMakeAgain = ({ changes, check }: WorkResult) => changes === "maybe" || check?.kinds.includes("build");
  if (results.slice(at + 1).some((result) => result.outcome === "worked" && mayMakeAgain(result))) return undefined;
  const before = results.slice(0, at).filter((result) => !result.onlyLooks);
  if (before.some((result) => mayCopyFile(result, name))) return undefined;
  const places = before
    .filter((result) => writesFile(result, name))
    .flatMap((result) => findPlaces(writtenText(result), name, result));
  const taken = gone.takesAway.flatMap(({ from }) => findPlaces(from, name, gone));
  const isTaken = (place: string) => taken.some((from) => isSamePlace(from, place));
  return places.length > 0 && places.every(isTaken) ? gone : undefined;
}

function mayCopyFile({ run }: WorkResult, name: string): boolean {
  const { command } = run.args ?? {};
  const copies = run.toolName === "fs.copy" || (typeof command === "string" && copiesFiles(command));
  return copies && includesName(JSON.stringify(run.args), name);
}

/** Every path in a text that ends with this file name, seen from the folder the work ran in. */
function findPlaces(text: string, name: string, { run }: WorkResult): string[] {
  const { cwd } = run.args ?? {};
  return text
    .split(/[\s"'`;|&<>(),=]+/u)
    .filter((place) => baseName(place).toLowerCase() === name.toLowerCase())
    .map((place) => (typeof cwd === "string" && !isAbsolute(place) ? `${cwd}/${place}` : place))
    .map((place) =>
      place
        .toLowerCase()
        .replace(/[\\/]+/gu, "/")
        .replace(/(^|\/)(?:\.\/)+/gu, "$1"),
    );
}

const isAbsolute = (place: string): boolean => /^(?:[a-z]:)?[\\/]/iu.test(place);

/** One may be written from the root of the disk, and the other from the workspace. */
function isSamePlace(one: string, other: string): boolean {
  return (
    one === other ||
    (isAbsolute(one) && !isAbsolute(other) && one.endsWith(`/${other}`)) ||
    (isAbsolute(other) && !isAbsolute(one) && other.endsWith(`/${one}`))
  );
}

/** A file that only went to another folder still has its name. What has no ending is taken for a folder. */
function takesFileAway({ takesAway }: WorkResult, name: string): boolean {
  const isName = (file: string) => baseName(file).toLowerCase() === name.toLowerCase();
  return takesAway.some(({ from, to }) => isName(from) && !(to && (isName(to) || !/\.\w+$/u.test(to))));
}

function writesFile(result: WorkResult, name: string): boolean {
  const text = writtenText(result);
  if (includesName(text, name)) return true;
  if (reportsItsWork(result)) return false;
  const extension = name.slice(name.lastIndexOf("."));
  return MAKES_ITS_OWN_FILE_NAME.test(result.run.toolName) && includesName(text, extension);
}

/** Work done elsewhere only reports what it made; its own steps are not recorded here. */
const reportsItsWork = ({ run, changes }: WorkResult): boolean =>
  changes === "maybe" && !run.toolName.startsWith("shell.");

/** Where a result says what it wrote. */
function writtenText(work: WorkResult): string {
  const { args = {}, result = {} } = work.run;
  if (reportsItsWork(work)) return JSON.stringify([args, result]);
  const { path, filename, note } = result;
  return [args.path, args.to, args.command, args.filename, args.fileName, args.note, path, filename, note]
    .filter((place) => typeof place === "string")
    .join("\n");
}

function findChecks(facts: FinishedWorkFacts, judged: readonly WorkCheckKind[]): ChatFinishedWorkThingRecord[] {
  const { request, results } = facts;
  const asked = askedChecks(request);
  const changedFiles = results.some((result) => result.changes === "files");
  return CHECK_KINDS.filter((kind) => !judged.includes(kind)).flatMap((kind) => {
    const accepts = acceptsFailedRun(kind, request);
    const row = { text: CHECKS[kind].title, ...judgeCheck(kind, results, { accepts }) };
    if (asked.includes(kind)) return [row];
    // Nobody asked for it, so it is worth a word only when it ran and doesn't pass any more.
    const ended = results.some(({ check }) => check?.kinds.includes(kind) && check.passed !== undefined);
    return changedFiles && ended && row.state !== "shown" ? [row] : [];
  });
}

function findFiles({ request, results, comparison }: FinishedWorkFacts, asked: Asked): ChatFinishedWorkThingRecord[] {
  return asked.files
    .filter((name) => !comparison?.things.some((thing) => includesName(thing.thing, name)))
    .map((name) => ({ text: `${FILE_FINDING}${name}`, ...judgeFile(name, results, request) }));
}

function findSources({ task, results, comparison }: FinishedWorkFacts): ChatFinishedWorkThingRecord[] {
  if (task !== "research" || results.some((result) => result.openedSource)) return [];
  if (comparison?.things.some((thing) => thing.thing === SOURCES_FINDING)) return [];
  return [
    {
      text: SOURCES_FINDING,
      state: "unconfirmed",
      toolRunIds: [],
      reason: "No recorded result opened a page or a file.",
      open: true,
    },
  ];
}

/** Statements of the reply the model found no result for. What the server can settle itself is settled here. */
function findClaims({ comparison, results }: FinishedWorkFacts): ChatFinishedWorkThingRecord[] {
  return (comparison?.unsupported ?? []).flatMap((text) => {
    const kind = askedCheck(text);
    const check = kind && judgeCheck(kind, results, { accepts: false });
    if (check?.state === "shown") return [];
    return [
      {
        text,
        state: "unconfirmed" as const,
        toolRunIds: check?.toolRunIds ?? [],
        reason: check?.reason ?? "The reply says this, but no recorded result shows it.",
        claim: true,
      },
    ];
  });
}

const idOf = (result: WorkResult): string => result.run.toolRunId;

const startSentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

function includesName(text: string, name: string): boolean {
  return text.toLowerCase().includes(name.toLowerCase());
}

function withoutUndefined(row: ChatFinishedWorkThingRecord): ChatFinishedWorkThingRecord {
  const { reason, open, claim, ...rest } = row;
  return { ...rest, ...(reason ? { reason } : {}), ...(open ? { open } : {}), ...(claim ? { claim } : {}) };
}
