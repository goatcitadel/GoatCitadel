/** What a request asks for, told from its words alone. The word tests are floors for clear cases, not a parser. */
import { FINISH_WHAT_IS_MISSING } from "@goatcitadel/contracts/chat-continue-message";
import type { WorkCheckKind } from "./chat-finished-work-commands.js";
import { detectSustainedCodingIntent } from "./chat-turn-execution-profile.js";

export type FinishedWorkTask = "coding" | "research";

const ASKS_FOR_WORDS_ONLY = /^\s*(?:explain|plan|describe|how|why|what is|what are)\b/iu;
const READS_ONLY = /^\s*(?:compare|review|research)\b/iu;
const REPAIRS = /\b(?:fix|debug|repair)\b[^.\n]{0,100}\b(?:bug|defect|error|regression)\b/iu;
const RESEARCHES = /\b(?:research|investigate|compare|audit|deep dive|literature review|comprehensive|thorough)\b/iu;
const RESEARCH_MATERIAL = /\b(?:sources?|evidence|research|audit|report|repository|repo|benchmarks?|literature)\b/iu;

/** Longer than any path. The word tests take time that grows with the square of such a run. */
const PASTED_RUN_CHARS = 400;

/** What the server lists by itself for a research reply that opened nothing. */
export const SOURCES_FINDING = "An answer based on opened sources";

/** The kind of task a request sets, or undefined when its finished work isn't compared. */
export function finishedWorkTask(request: string): FinishedWorkTask | undefined {
  const missing = askedByContinue(request);
  if (missing === undefined) return taskOf(request);
  // These are parts of a task, and one part seldom tells which kind of task it was.
  return taskOf(missing) ?? (missing.includes(SOURCES_FINDING) ? "research" : "coding");
}

/** What Continue asks for, without its own first words. Undefined for every other message. */
export function askedByContinue(request: string): string | undefined {
  return request.startsWith(FINISH_WHAT_IS_MISSING) ? request.slice(FINISH_WHAT_IS_MISSING.length).trim() : undefined;
}

function taskOf(request: string): FinishedWorkTask | undefined {
  const words = eachRun(request, (run) => run);
  if (ASKS_FOR_WORDS_ONLY.test(words)) return undefined;
  if (detectSustainedCodingIntent(words) || (!READS_ONLY.test(words) && REPAIRS.test(words))) return "coding";
  return RESEARCHES.test(words) && RESEARCH_MATERIAL.test(words) ? "research" : undefined;
}

function eachRun(text: string, read: (run: string) => string): string {
  return text.replace(/\S+/gu, (run) => (run.length > PASTED_RUN_CHARS ? "" : read(run)));
}

/** "Don't run the tests", "without touching X", "I will push it myself": nothing that this reply is asked to do. */
const RULED_OUT =
  /\b(?:(?:do not|don['’]t|never)(?! forget\b)|without|skip|ignore|avoid|no need to|I will|I['’]ll)\b(?:(?!,? (?:but|then)\b|, (?:and|just)\b)(?:[^.;!?\n]|[.!?](?=\S))){0,500}/giu;
const BEGINS_BY_RULING_OUT = /^\s*(?:please\s+)?(?:do not|don['’]t|never|no need to|I will|I['’]ll)\b/iu;

/** A thing that leaves nothing to do, such as "Don't run the tests". */
export function onlyRulesOut(thing: string): boolean {
  return BEGINS_BY_RULING_OUT.test(thing) && !/\w/u.test(thing.replace(RULED_OUT, "").replace(/\bplease\b/iu, ""));
}

const LIBRARY_NAME = /\b(node|next|nuxt|vue|react|express|three|d3|chart)\.js\b/giu;
/** A file, a path, a host or an address. */
const PLACE = /(?:[\w.@~-]*[\\/])*[\w.@~-]*\w\.[a-z]\w*|\S*[\\/]\S*[\\/]\S*|\S+@\S+|(?<!\w)\.\w[\w.-]*/gu;

function plainWords(text: string): string {
  const said = text.replace(RULED_OUT, "").replace(LIBRARY_NAME, "$1");
  return eachRun(said, (run) => (/[.@\\/]/u.test(run) ? run.replace(PLACE, "") : run));
}

/** A check is asked for when it is to run, to pass or to be repaired. Its name alone may be a part of the program. */
const asksFor = (check: string): RegExp =>
  new RegExp(
    [
      String.raw`\b(?:re-?)?(?:run|execute|verify|ensure|make sure|confirm)\b(?:(?!\b(?:add|write|create)\b)[^.;\n]){0,200}\b${check}\b(?!-)`,
      String.raw`\b(?:fix|repair) (?:(?!and\b)[\w-]+ ){0,3}${check}(?=\s*$|[,:)]| (?:and|then|in|on|for|of|from|with|so|until|again)\b)`,
      String.raw`\b${check}\b(?!-)[^.;\n]{0,200}\b(?:pass|passes|passing|green|clean|succeeds?|works)\b`,
      String.raw`\b(?:passing|working) ${check}\b`,
    ].join("|"),
    "iu",
  );
const CHECK_NAMES: readonly (readonly [WorkCheckKind, string])[] = [
  ["tests", "tests?(?: suites?)?"],
  ["lint", "(?:es)?lint(?:er|ing)?(?: (?:check|errors?|warnings?))?"],
  ["types", String.raw`(?:type-?\s?check(?:s|er|ing)?|tsc|type errors?)`],
  ["build", "builds?"],
];
const ASKED_CHECKS = CHECK_NAMES.map(([kind, name]) => [kind, asksFor(name)] as const);
const OF_ALL_KINDS = "(?:(?:the|all|unit|integration) )*";
const ONLY_NAMED = CHECK_NAMES.map(
  ([kind, name]) => [kind, new RegExp(String.raw`^\s*${OF_ALL_KINDS}${name}\W*$`, "iu")] as const,
);
const BEGINS_WITH_A_CHECK = new RegExp(
  String.raw`^\s*${OF_ALL_KINDS}(?:${CHECK_NAMES.map(([, name]) => name).join("|")})\b`,
  "iu",
);
/** What begins like this is at most about a check: it writes one, or explains it. */
const ONLY_ABOUT_IT =
  /^\s*(?:please\s+)?(?:add|write|create|extend|configure|set up|install|document|build|explain|describe|plan|how|why|what)\b/iu;
const THAT = String.raw`(?<!\b(?:sure|ensure|check|verify|confirm|so) )that`;
const TELLS_WHICH = new RegExp(String.raw`\b(?:where|which|${THAT})\b`, "iu");

/** The check a thing asks to run or to pass. */
export function askedCheck(thing: string): WorkCheckKind | undefined {
  const words = plainWords(thing).split(TELLS_WHICH)[0]!;
  const asked = ONLY_ABOUT_IT.test(words)
    ? words
        .split(/\b(?:and|then)\b|[,;]/iu)
        .slice(1)
        .join(", ")
    : words;
  return ASKED_CHECKS.find(([, pattern]) => pattern.test(asked))?.[0];
}

export function askedChecks(request: string): WorkCheckKind[] {
  const found = new Set(shareVerb(readParts(plainWords(request))).map(askedCheck));
  return ASKED_CHECKS.flatMap(([kind]) => (found.has(kind) ? [kind] : []));
}

/** "Run lint and the tests": the second entry of such a list has no verb of its own. */
function shareVerb(parts: readonly string[]): string[] {
  let runs = false;
  return parts.map((part) => {
    const whole = runs && BEGINS_WITH_A_CHECK.test(part) ? `run ${part}` : part;
    runs = /\b(?:run|execute)\b/iu.test(whole);
    return whole;
  });
}

/** The same for a thing that is listed from a request, where such an entry can stand alone. */
export function askedCheckIn(request: string): (thing: string) => WorkCheckKind | undefined {
  const asked = askedChecks(request);
  return (thing) =>
    askedCheck(thing) ?? ONLY_NAMED.find(([kind, name]) => asked.includes(kind) && name.test(thing))?.[0];
}

function readParts(request: string): string[] {
  return request.replace(/[^\S\n]+/gu, " ").split(/[;\n]|\.(?=\s|$)|, ?(?:and |then )?| (?:and|then) /u);
}

const RUNS_AND_REPORTS =
  /^\W*(?:(?:please|now|just|(?:can|could|would|will) you)\s+)*(?:re-?)?(?:run|execute|check|see|find out|tell me|show me|list|report)\b/iu;
const WANTS_SUCCESS =
  /\b(?:fix|debug|repair|resolve|correct|pass|passes|passing|green|clean|succeeds?|make sure|ensure)\b/iu;
const WANTS_A_FAILING_TEST =
  /\b(?:write|add|create)\b[^.\n]{0,60}\bfailing test\b|\btests? (?:that|which) (?:fails?|should fail)\b/iu;

/** Whether a failed run is an answer too: the request only wants to hear how it ends, or asks for a failing test. */
export function acceptsFailedRun(kind: WorkCheckKind, request: string): boolean {
  const said = request.replace(RULED_OUT, "").replace(/\b(?:whether|if)\b[^.,;!?\n]{0,300}/giu, "");
  if (WANTS_SUCCESS.test(plainWords(said))) return false;
  if (kind === "tests" && WANTS_A_FAILING_TEST.test(said)) return true;
  return (
    RUNS_AND_REPORTS.test(said) &&
    !readParts(said).some((part) => asksForChange(part) && requestedFiles(part).length === 0)
  );
}

const CONDITION = String.raw`(?:once|when|if|after|as soon as)\b[^,;\n]{0,200}?\b(?:pass(?:es)?|green|works?|succeeds?|clean)`;
const CONDITION_FIRST = new RegExp(String.raw`^\s*${CONDITION}\b,?\s*(?:then\s+)?`, "iu");
const CONDITION_LAST = new RegExp(String.raw`[,\s]+(?:only\s+)?${CONDITION}[.\s]*$`, "iu");

/** "Push it once the tests pass" also asks to push it. */
export function withoutCondition(thing: string): string {
  return thing.replace(CONDITION_FIRST, "").replace(CONDITION_LAST, "");
}

const CHANGES_SOMETHING =
  /^\s*(?:please\s+)?(?:fix|repair|correct|change|update|implement|refactor|rename|remove|delete|replace|move|copy|convert|migrate|install|configure|set up|commit|push|deploy|publish|send|post|save|export|extend|clean up|format|merge|revert|insert|append|edit|modify|patch|introduce|extract|split|upgrade|bump)\b/iu;
const MAKES_SOMETHING =
  /^\s*(?:please\s+)?(?:add|write|create|make(?!\s+sure)|generate|build|produce|prepare|draft)\b/iu;
const TEXT_FOR_THE_REPLY =
  /\b(?:summary|explanation|report|comparison|list|table|overview|recommendations?|answer|description|notes?|outline|plan|review|findings|conclusions?|reasons?)\b/iu;
/** Text for a note someone keeps is done only once the note holds it. */
const PUTS_INTO_NOTES =
  /\b(?:to|in|into) (?:(?:my|our|the|this|that) (?:[\w'’-]+ ){0,4}(?:notes?|vault|journal|diary)\b|(?:my |the )?obsidian\b|\[\[)/iu;
const NAMES_A_FILE =
  /[\w-]\.(?:md|txt|pdf|docx|pptx|csv|xlsx|json|ya?ml|toml|html|css|tsx?|jsx?|mjs|cjs|py|rs|go|java|cs|sh|ps1|sql)\b/iu;

/** A thing that only a recorded change can show. A summary or a table can also be in the reply itself. */
export function asksForChange(thing: string): boolean {
  if (CHANGES_SOMETHING.test(thing)) return true;
  if (!MAKES_SOMETHING.test(thing)) return false;
  if (!TEXT_FOR_THE_REPLY.test(thing) || PUTS_INTO_NOTES.test(thing)) return true;
  return NAMES_A_FILE.test(thing.replace(LIBRARY_NAME, "$1"));
}

const SMALL_WORDS: ReadonlySet<string> = new Set(
  "the and for with that this from into are was were has have had not but its it's all any can will you your please then than also".split(
    " ",
  ),
);

/** Anything longer is pasted data, and its beginning tells it apart. */
const WORD_CHARS = 40;

/** How much of a text's own words another text has too, from 0 to 1. Word endings may differ. */
export function sharedWords(text: string, other: string): number {
  return wordsSharedWith(other)(text);
}

/** The same for one text after the other. The other one can be long, so its words are read once. */
function wordsSharedWith(other: string): (text: string) => number {
  const beginnings = new Set(
    readWords(other).flatMap((word) => Array.from({ length: word.length - 2 }, (_, index) => word.slice(0, index + 3))),
  );
  return (text) => {
    const words = readWords(text);
    if (words.length === 0) return 0;
    const shared = words.filter((word) => beginnings.has(word.slice(0, Math.max(3, Math.ceil(word.length * 0.6)))));
    return shared.length / words.length;
  };
}

/** Each word once. */
function readWords(text: string): string[] {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((word) => word.slice(0, WORD_CHARS));
  return [...new Set(words)].filter((word) => !SMALL_WORDS.has(word));
}

export type ThingOrigin = "quoted" | "reworded" | "foreign";

/**
 * Where a thing that the comparing model lists comes from. A web page or a tool result can make that model list its
 * own, so only a close quote of what the person asked for may become work, and what they never named is left out.
 */
export function originIn(request: string): (listed: string) => ThingOrigin {
  const shared = wordsSharedWith(request);
  const known = request.toLowerCase();
  const isQuoted = quotesFrom(request);
  /** "src/price.ts" may be called "price.ts" there, and "CHANGELOG.md" the changelog. */
  const isKnown = (place: string) => {
    const file = place.replace(/^(?:[\w@-]+[\\/])+/u, "");
    const name = file.replace(/\.\w+$/u, "");
    return known.includes(place) || known.includes(file) || (name.length > 2 && known.includes(name));
  };
  return (listed) => {
    const text = listed.replace(LIBRARY_NAME, "$1").toLowerCase();
    const places = text.split(/\s+/u).flatMap((run) => run.match(PLACE) ?? []);
    if (shared(text) < 0.5 || !places.every(isKnown)) return "foreign";
    return isQuoted(text) ? "quoted" : "reworded";
  };
}

/** Whether a word can begin what someone is told to do, and which sentence it is in. */
interface SaidWord {
  readonly word: string;
  readonly begins: boolean;
  readonly sentence: number;
}

const LEADS_ON: ReadonlySet<string> = new Set("and then also please now just".split(" "));
const ASKS_YOU: ReadonlySet<string> = new Set("can could would will want need like".split(" "));
const LEFT_OUT_OF_QUOTES: ReadonlySet<string> = new Set(
  "a an the it its this that these those to of in on at for with and or is are be all any please then also now just my your our".split(
    " ",
  ),
);
/** How far a quote may reach past its own words, as when the entries of a list share their verb. */
const QUOTE_REACH = 40;

function quotesFrom(request: string): (listed: string) => boolean {
  const said = readSaidWords(request.replace(RULED_OUT, " "));
  return (listed) => {
    const quote = readSaidWords(listed).flatMap(({ word }) => (LEFT_OUT_OF_QUOTES.has(word) ? [] : [word]));
    if (quote.length === 0) return false;
    return said.some(({ word, begins, sentence }, at) => {
      if (!begins || word !== quote[0]) return false;
      let found = 1;
      const end = Math.min(said.length, at + quote.length + QUOTE_REACH);
      for (let next = at + 1; next < end && found < quote.length && said[next]!.sentence === sentence; next += 1) {
        if (isSameWord(said[next]!.word, quote[found]!)) found += 1;
      }
      return found === quote.length;
    });
  };
}

function readSaidWords(text: string): SaidWord[] {
  const said: SaidWord[] = [];
  let sentence = 0;
  let begins = true;
  for (const [token] of text.toLowerCase().matchAll(/[\p{L}\p{N}]+|[.!?]+(?=\s|$)|[\n,;:)]/gu)) {
    if (/^[\p{L}\p{N}]/u.test(token)) {
      const asksYou = token === "you" && ASKS_YOU.has(said.at(-1)?.word ?? "");
      said.push({ word: token, begins, sentence });
      begins = LEADS_ON.has(token) || asksYou || (begins && LEFT_OUT_OF_QUOTES.has(token));
    } else {
      begins = true;
      if (/^[.!?\n]/u.test(token)) sentence += 1;
    }
  }
  return said;
}

/** The same word, perhaps with another ending. */
function isSameWord(one: string, other: string): boolean {
  if (one === other) return true;
  if (one[0] !== other[0]) return false;
  if (`${one}s` === other || `${other}s` === one) return true;
  let same = 1;
  while (same < one.length && one[same] === other[same]) same += 1;
  return same >= Math.max(4, Math.max(one.length, other.length) * 0.6);
}

const OUTPUT_FILE = String.raw`(?:[\w.-]+[\\/])*([\w.-]+\.(?:md|txt|pdf|docx|pptx|csv|xlsx))\b`;
const WRITES_A_FILE = /\b(?:create|write|save|export|generate|deliver|output)\b/giu;
const FILE_IS_THE_OBJECT = new RegExp(String.raw`^\s+(?:(?:a|an|the)\s+)?["'\x60]?${OUTPUT_FILE}`, "iu");
const FILE_IS_THE_TARGET = new RegExp(String.raw`\b(?:to|as|named|called)\s+(?:the\s+)?["'\x60]?${OUTPUT_FILE}`, "giu");
const FILE_IS_NAMED = new RegExp(String.raw`\b(?:a|the) file named\s+["'\x60]?${OUTPUT_FILE}`, "giu");
/** After these a sentence tells of a bug, a case or what a program does. "to summary.md" and "to the file" don't. */
const DESCRIBES = new RegExp(
  String.raw`\b(?:where|when|which|who|if|unless|${THAT}|for \w+ing|to (?!(?:a|an|the|it|this|each|my|our|your)\b|["'\x60]?[\w./\\-]*\.\w)["'\x60]?\w+)\b`,
  "iu",
);
const BEGINS_HERE =
  /(?:^|[,:)]|\b(?:and|then|also|please|now|just|(?:can|could|would|will) you))\s*(?:[-*•]\s*|\d+\)\s*)?$/iu;

/** The names of output files the person tells this reply to write. Whatever is only described is not one of them. */
export function requestedFiles(request: string): string[] {
  const asked = request.replace(RULED_OUT, "");
  const verbs = [...asked.matchAll(WRITES_A_FILE)];
  const written = verbs.flatMap((verb, index) => {
    if (!tellsThisReply(asked, verb.index)) return [];
    const rest = asked.slice(verb.index + verb[0].length, verbs[index + 1]?.index);
    const clause = rest
      .split(/[;!?\n]|\.(?=\s|$)/u)[0]!
      .slice(0, 500)
      .split(DESCRIBES)[0]!;
    const object = FILE_IS_THE_OBJECT.exec(clause)?.[1];
    return object ? [object] : [...clause.matchAll(FILE_IS_THE_TARGET)].map((match) => match[1]!);
  });
  const named = [...asked.matchAll(FILE_IS_NAMED)].flatMap((match) =>
    tellsThisReply(asked, match.index) ? [match[1]!] : [],
  );
  return [...new Set([...written, ...named])];
}

const TAKES_AWAY = /\b(?:move|rename|delete|remove|archive)((?:\s+(?!(?:and|then)\b)[^\s,;]+){1,6})/giu;
const MEANS_THE_FILE = /^\s+(?:it|them|both|this|that|to|as)\b|\bfiles?\b/iu;

/** "Write it to draft.md, then rename the file": the request itself wants this file gone in the end. */
export function asksToTakeAway(request: string, name: string): boolean {
  // "the draft" is draft.md, and "the csv" is prices.csv.
  const shortNames = name.toLowerCase().split(".");
  return [...request.replace(RULED_OUT, "").matchAll(TAKES_AWAY)].some(
    ([, object = ""]) =>
      MEANS_THE_FILE.test(object) ||
      object.toLowerCase().includes(name.toLowerCase()) ||
      object
        .toLowerCase()
        .split(/[^\p{L}\p{N}_-]+/u)
        .some((word) => shortNames.includes(word)),
  );
}

function tellsThisReply(request: string, at: number): boolean {
  const before = request.slice(Math.max(0, at - 300), at);
  const sentence = before.split(/[.!?;](?=\s)|\n/u).at(-1)!;
  return BEGINS_HERE.test(sentence) && !DESCRIBES.test(sentence);
}
