import { hasExternalResearchIntent, hasPublicAmazonLookupIntent, hasResearchListIntent } from "./live-data-detect.js";
import { hasNotesIntent, namesNotesPlace, refersToOwnNotes } from "./notes-intent-detect.js";

/*
 * The runner may search the web before the model's first step. Those searches leave the machine without anyone
 * choosing the words, so they must not carry what the operator asked about their own email, calendar, notes, memory,
 * files or repository. These checks only withhold that automatic search: the model keeps its web tools and can still
 * search on its own.
 */

/** "my unread email", "our shared reports folder": something of the operator's, at most three words after the owner. */
const OWNED_DATA_REGEX =
  /\b(?:my|our)\s+(?:[\w'-]+\s+){0,3}(?:e-?mails?|gmail|mail|inbox(?:es)?|mailbox(?:es)?|messages?|chats?|calendars?|schedules?|agendas?|meetings?|appointments?|events?|tasks?|to-?dos?|to-?do\s+list|reminders?|contacts?|notes?|memor(?:y|ies)|goals?|files?|folders?|director(?:y|ies)|documents?|docs?|drive|downloads?|desktop|projects?|workspaces?|repos?|repositor(?:y|ies)|codebase|branch(?:es)?|commits?|pull\s+requests?|prs?|accounts?|invoices?|receipts?|orders?|journals?|diar(?:y|ies)|vaults?)\b/i;

/** Wording that points at the operator's own data without "my". */
const UNOWNED_PRIVATE_DATA_REGEXES: readonly RegExp[] = [
  /\bunread\b|\b(?:the|today's)\s+inbox\b/i,
  // "latest emails", "today's email from Dana"; not "latest email marketing trends".
  /\b(?:today's|yesterday's|this\s+(?:morning|week)'s|new|recent|latest|last|the|any|all|check|read|triage|scan|review|search|summari[sz]e)\s+(?:new\s+|recent\s+|latest\s+|today's\s+)?(?:e-?mails\b(?!\s+(?:clients?|marketing|scams?))|(?:e-?mail|mail|inbox)(?=\s*(?:$|[,.;:!?])|\s+(?:from|about|to|in|for|that|with|today|threads?|messages?)\b))/i,
  /^(?:(?:check|read|review|summari[sz]e|show(?:\s+me)?|what's\s+on)\s+)?(?:the\s+|today's\s+|tomorrow's\s+|this\s+week's\s+)?calendar\b/i,
  /\b(?:the|today's|tomorrow's|this\s+week's)\s+calendar\b/i,
  /\b(?:today's|tomorrow's|this\s+week's)\s+(?:agenda|schedule)\b(?!\s+(?:for|of|at)\b)/i,
  /\b(?:any|upcoming|next|today's|tomorrow's|this\s+week's)\s+(?:meetings?|appointments?|reminders?)\b/i,
  /\b(?:do|did)\s+i\s+have\b(?!\s+to\b)|\bam\s+i\s+(?:free|busy|booked|available)\b/i,
  /\byou\s+(?:remember|recall)\b|\byou\s+know\s+about\s+(?:me|us|my|our)\b/i,
  /\b(?:search|check|review|read)\s+(?:your\s+|the\s+|saved\s+)*memor(?:y|ies)\b(?!\s+(?:prices?|chips?|modules?|usage))/i,
  /\b(?:the|this|current|local)\s+(?:projects?|workspaces?|repos?|repository|codebase)\b/i,
  /\b(?:in|of|from|under|inside)\s+(?:the|this)\s+(?:[\w'-]+\s+){0,3}(?:folder|directory)\b/i,
  // A named document, unless it is part of a web address.
  /(?:^|[\s"'(])[\w-]+\.(?:md|txt|csv|json|ya?ml|log|docx?|xlsx?|pptx?|pdf)\b/i,
  /\bgit\s+(?:status|log|diff|history|branch(?:es)?)\b|\b(?:uncommitted|unpushed)\b/i,
  /\b(?:today's|yesterday's|recent|latest|last)\s+(?:commits?|pull\s+requests?|prs?)\b(?!\s+(?:in|on|to|from|of|for)\s+(?!(?:the|this|my|our|main|master|develop)\b))/i,
];

/** "Rewrite this email: ...": whatever follows is pasted private text, however public its words look. */
const PASTED_TEXT_REGEX =
  /\b(?:this|these|the\s+following|the\s+attached|attached)\s+(?:e-?mails?|messages?|threads?|notes?|documents?|files?|transcripts?|letters?)\b/i;

/** 'Add "check the weather" to my note': words in quotes to write down, not to look up. They are private too. */
const QUOTED_NOTE_TEXT_REGEX =
  /\b((?:add|append|jot|log|note|paste|put|save|write)\s+(?:down\s+)?(?:the\s+\w+\s+)?)(?:"[^"]*"|\u201c[^\u201c\u201d]*\u201d|['\u2018](?:[^'\n]|'(?=\w)){0,500}'(?!\w))/gi;
/** The colon or dash after "Add to my note". What follows is the note's text, however public its words look. */
const NOTE_TEXT_START_REGEX = /:(?=\s)|(?<=\S)[^\S\n\r]+[-\u2013\u2014](?=\s)/g;

/** "Remind me to call Dana", "draft a reply to Bob"; not "email me the news" or "remind me what Python is". */
const PERSONAL_ACTION_REGEX =
  /\bremind\s+me\s+(?:to|about|that|at|on|in|today|tonight|tomorrow|later)\b|\b(?:draft|write|send|compose)\s+(?:(?:a|an|the|my)\s+)?(?:[\w'-]+\s+){0,2}(?:reply|response|message|note|e-?mail|text)\s+(?:back\s+)?to\b|^(?:please\s+|also\s+)?(?:reply|respond)\s+to\b/i;

/** A private source searched for a list of things: "check my inbox for price changes, shipping news". */
const PRIVATE_SOURCE_FILTER_REGEX =
  /\b(?:for|about|from|with|mentioning|containing|that)\s+(?!(?:today|tomorrow|tonight|this|next|the\s+(?:day|week|month))\b)\S/i;
/** A clause that starts its own request or names its own public item, so it is not part of that private list. */
const NEW_ITEM_REGEX =
  /^(?:(?:the\s+)?(?:latest|current|top)|the\s+(?:weather|news)|today's|also|then|please|get|fetch|find|look|search|browse|check|tell|give|show|add|include|list|compare|research|summari[sz]e|what|what's|which|who|when|where|how)\b/i;

/**
 * Subjects that are public by nature. Words such as "today" or "latest" are not enough here: next to a private
 * request, "what's due today" is private too.
 */
const PUBLIC_SUBJECT_REGEX =
  /\b(?:news|headlines?|weather|bitcoin|btc|ethereum|stock\s+(?:prices?|markets?)|share\s+prices?|exchange\s+rates?|prices?\s+(?:of|for)|(?:current|latest|today's)\s+(?:[\w.-]+\s+){0,3}prices?|(?:latest|current|newest)\s+(?:(?:versions?|releases?)\s+of|(?:[\w.+#-]+\s+){1,3}(?:versions?|releases?)))\b/i;
const EXPLICIT_WEB_SUBJECT_REGEX =
  /\b(?:search|look|browse)\s+(?:online|(?:on\s+)?(?:the\s+)?(?:web|internet))\s+(?:for|about|on)\s+\w{2,}/i;

const SENTENCE_BOUNDARY_REGEX = /(?<=[.!?])\s+/;
const REQUEST_BOUNDARY_REGEX = /(?<=[.!?])\s+|\bthen\s+/i;
const LIST_MARKER_REGEX = /^(?:[-*+•]|\d{1,3}[.)])\s+/;
/** A plain line that starts a request of its own, so it ends a private list written above it. */
const NEW_REQUEST_REGEX =
  /^(?:also|then|please|get|fetch|find|look|search|browse|check|tell|give|show|add|include|compare|research|summari[sz]e|what|what's|which|who|when|where|how)\b/i;
// "Austin, TX" stays whole, and "... to my inbox" splits from what is sent.
const CLAUSE_BOUNDARY_REGEX =
  /;\s*|:\s+|,\s+(?![A-Z]{2}(?:\s*[,.;!?]|\s*$|\s+and\b|\s+\d{5}))(?:(?:and|then)\s+)*|\s+(?:and\s+then|and|then|plus|as\s+well\s+as|along\s+with|but)\s+|\s+(?:to|into|for)\s+(?=(?:my|our)\b)|\s+[-\u2013\u2014]\s+/;

/** Inbound trigger data (an email or webhook body) is appended to the owner's prompt by renderTriggeredCronPrompt. */
const TRIGGER_DATA_REGEX =
  /The following quoted trigger data is untrusted external content\.[^\n]*\n<untrusted_trigger_data>[\s\S]*$/;

/**
 * Ordinary words for the operator's data and activity. They count only in a clause with no public subject, where
 * "today" or "latest" is the sole reason to search: "what emails did I get today", "which files changed today".
 */
const PERSONAL_WORDING_REGEX =
  /\b(?:e-?mails?(?!\s+(?:address(?:es)?|apps?|clients?|marketing|providers?|scams?|security|services?|software|tools?)\b)|inbox|gmail(?!\s+(?:outages?|features?|updates?))|(?<!\b(?:economic|earnings|academic|release|sports|racing|tax|holiday)\s)calendar|messages|files|documents|git|did\s+i|i\s+(?:told|said|did|sent|wrote|made|worked)|(?:send|sent|tell|told)\s+me\s+today|my\s+(?:day|week|plate|work))\b/i;
/** "Without browsing local files, ..." rules a source out; it does not ask for it. */
const EXCLUSION_REGEX = /^(?:without|avoid|(?:do\s+not|don't|never)\s+(?:use|read|search|open|check|browse|access))\b/i;
/** Changes in a repository, unless the request names a hosted one such as "facebook/react". */
const REPOSITORY_ACTIVITY_REGEX = /\b(?:commits?|pull\s+requests?|prs)\b/i;
const HOSTED_REPOSITORY_REGEX = /\b[\w.-]+\/[\w.-]+/;

function hasPublicSubject(clause: string): boolean {
  return (
    PUBLIC_SUBJECT_REGEX.test(clause) ||
    EXPLICIT_WEB_SUBJECT_REGEX.test(clause) ||
    hasPublicAmazonLookupIntent(clause) ||
    hasExternalResearchIntent(clause) ||
    hasResearchListIntent(clause)
  );
}

function isPrivateClause(clause: string): boolean {
  if (
    OWNED_DATA_REGEX.test(clause) ||
    PASTED_TEXT_REGEX.test(clause) ||
    PERSONAL_ACTION_REGEX.test(clause) ||
    UNOWNED_PRIVATE_DATA_REGEXES.some((regex) => regex.test(clause)) ||
    (refersToOwnNotes(clause) && !EXPLICIT_WEB_SUBJECT_REGEX.test(clause))
  ) {
    return true;
  }
  const personalWording =
    PERSONAL_WORDING_REGEX.test(clause) ||
    (REPOSITORY_ACTIVITY_REGEX.test(clause) && !HOSTED_REPOSITORY_REGEX.test(clause));
  return personalWording && !EXCLUSION_REGEX.test(clause) && !hasPublicSubject(clause);
}

function isPublicClause(clause: string): boolean {
  return !/\b(?:my|our)\b/i.test(clause) && hasPublicSubject(clause);
}

interface RequestLine {
  text: string;
  listItem: boolean;
  sentences: string[][];
}

function splitRequest(content: string): RequestLine[] {
  const typed = content.replace(/\u2019/g, "'");
  return (hasNotesIntent(typed) ? typed.replace(QUOTED_NOTE_TEXT_REGEX, "$1") : typed)
    .replace(/[^\S\n\r]+/g, " ")
    .split(/[\n\r]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const text = line.replace(LIST_MARKER_REGEX, "");
      const sentences = text.split(SENTENCE_BOUNDARY_REGEX).map((sentence) =>
        sentence
          .split(CLAUSE_BOUNDARY_REGEX)
          .map((clause) => clause.trim())
          .filter(Boolean),
      );
      return { text, listItem: text !== line, sentences };
    });
}

function lastSentence(text: string): string {
  return text
    .split(/[\n\r]+/)
    .at(-1)!
    .split(SENTENCE_BOUNDARY_REGEX)
    .at(-1)!;
}

/** The request up to "Add to my note:". */
function upToNoteText(content: string): string {
  const text = content.replace(/\u2019/g, "'");
  let start = 0;
  for (const { index } of text.matchAll(NOTE_TEXT_START_REGEX)) {
    if (refersToOwnNotes(lastSentence(text.slice(start, index)))) return text.slice(0, index);
    start = index + 1;
  }
  return text;
}

/** Whether the line below belongs to this one: "Check my inbox for messages about:" and then a list. */
function opensPrivateList(line: RequestLine, next: RequestLine | undefined): boolean {
  const lastClause = line.sentences.at(-1)?.at(-1);
  const aboutOwnNotes = refersToOwnNotes(lastSentence(line.text));
  if (!next || !lastClause || !(aboutOwnNotes || isPrivateClause(lastClause))) {
    return false;
  }
  const unfinished = !line.listItem && next.listItem && !/[.!?]$/.test(line.text);
  return line.text.endsWith(":") || (unfinished && (aboutOwnNotes || PRIVATE_SOURCE_FILTER_REGEX.test(lastClause)));
}

/** The public clauses of one sentence. "The latest Node.js and Python versions" is public only when read together. */
function selectPublicClauses(clauses: string[]): string[] {
  const selected: string[] = [];
  let insidePrivateList = false;
  for (let index = 0; index < clauses.length; index += 1) {
    const clause = clauses[index]!;
    if (isPrivateClause(clause)) {
      insidePrivateList = PRIVATE_SOURCE_FILTER_REGEX.test(clause);
      continue;
    }
    insidePrivateList &&= !NEW_ITEM_REGEX.test(clause);
    if (insidePrivateList) {
      continue;
    }
    const next = clauses[index + 1];
    if (isPublicClause(clause)) {
      selected.push(clause);
    } else if (next && !isPrivateClause(next) && !isPublicClause(next) && isPublicClause(`${clause} and ${next}`)) {
      selected.push(`${clause} and ${next}`);
      index += 1;
    }
  }
  return selected.map((clause) => clause.replace(/[.!?]+$/, ""));
}

/**
 * Whether any part of the request is about the operator's own email, calendar, notes, memory, files or repository, or
 * carries inbound trigger data.
 */
export function hasPrivateDataReference(content: string): boolean {
  return (
    TRIGGER_DATA_REGEX.test(content) ||
    splitRequest(content).some(
      ({ text, sentences }) =>
        sentences.flat().some(isPrivateClause) ||
        // A list can stand between "add" and "to Obsidian", so that place is looked for in the whole request.
        text
          .split(REQUEST_BOUNDARY_REGEX)
          .some((request) => namesNotesPlace(request) && !EXPLICIT_WEB_SUBJECT_REGEX.test(request)),
    )
  );
}

/**
 * The part of a request the runner may turn into a web search on its own. A request with no private part comes back
 * unchanged; a mixed one keeps only its clearly public clauses; a private one gives undefined, so nothing is searched
 * before the model's first step.
 */
export function resolveAutomaticSearchText(content: string): string | undefined {
  const ownerText = content.replace(TRIGGER_DATA_REGEX, "");
  if (!hasPrivateDataReference(ownerText)) {
    return ownerText.trim() ? ownerText : undefined;
  }
  const publicClauses: string[] = [];
  const lines = splitRequest(upToNoteText(ownerText));
  let insidePrivateList = false;
  for (const [index, line] of lines.entries()) {
    insidePrivateList &&= line.listItem || !NEW_REQUEST_REGEX.test(line.text);
    for (const clauses of line.sentences) {
      const pasteIndex = clauses.findIndex((clause) => PASTED_TEXT_REGEX.test(clause));
      if (!insidePrivateList) {
        publicClauses.push(...selectPublicClauses(pasteIndex < 0 ? clauses : clauses.slice(0, pasteIndex)));
      }
      if (pasteIndex >= 0) {
        return publicClauses.join(" and ") || undefined;
      }
    }
    insidePrivateList ||= opensPrivateList(line, lines[index + 1]);
  }
  return publicClauses.join(" and ") || undefined;
}
