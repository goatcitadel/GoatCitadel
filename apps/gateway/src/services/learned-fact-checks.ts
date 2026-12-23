import { redactSecretText } from "@goatcitadel/contracts";
import { identifyProperties, memoryIntentSentences } from "./memory-intent-service.js";

/**
 * Reads of a fact's own words, used to decide whether it may be saved without asking. They are word lists, not
 * understanding: they miss some personal details and hold back some ordinary facts. Every doubt means asking.
 */

export type PersonalDetail = "health" | "money" | "contact" | "people" | "belief";

const PERSONAL: ReadonlyArray<readonly [PersonalDetail, RegExp]> = [
  [
    "health",
    /\b(?:allerg\w*|intoleran\w*|diabet\w*|asthma\w*|cancer|epilep\w*|depress\w*|anxiety|adhd|autis\w*|bipolar|dyslexi\w*|disab(?:led|ility|ilities)|deaf|blind|colou?r[\s-]?blind|pregnan\w*|medicat\w*|medicines?|prescri\w*|dos(?:e|age)s?|diagnos\w*|illness\w*|disease\w*|disorder\w*|symptom\w*|therap\w*|surger\w*|hospital\w*|doctors?|dentists?|clinic\w*|blood|health|injur\w*|chronic|ptsd|ocd|dementia|insulin|strokes?|sober|alcoholi\w*|addict\w*|vaccin\w*|weigh\w*|bmi|celiac|coeliac|migraines?|insomnia|hiv|std)\b/iu,
  ],
  [
    "money",
    /[$€£¥]\s?\d|\b\d[\d,.]*\s?(?:k\b|usd|eur|gbp|dollars?|euros?|pounds?)|\b(?:make|charge|get)s?\s+\d{2,}|\d\s+(?:an?|per)\s+(?:year|month|week|day|hour)\b|\b(?:salar\w*|wages?|incomes?|earn\w*|paid|pays?|bonus(?:es)?|debts?|loans?|mortgages?|rent|savings?|invest\w*|stocks?|shares?|crypto\w*|bitcoin|bank\w*|iban|credit|tax(?:es)?|pensions?|bankrupt\w*|net\s+worth|budgets?|afford\w*)\b/iu,
  ],
  [
    "contact",
    /[\w.+-]+@[\w-]+\.\w+|\bhttps?:\/\/|\bwww\.|(?:\+?\d[\s().-]*){7,}|\b(?:live[sd]?|living|reside[sd]?|moved|located|based|born|grew\s+up)\b|\b(?:address\w*|home|house|apartment|flat|postcode|zip\s*code|neighbou?rhood|phone|mobile\s+number|e-?mail|birthdays?|birth|years?\s+old|passports?|licen[cs]es?|ssn|social\s+security|national\s+insurance)\b|\b\d+\s+(?:\p{L}+\s+){1,3}(?:street|st|avenue|ave|road|rd|lane|ln|drive|boulevard|blvd|way|court|square)\b/iu,
  ],
  [
    "people",
    /\b(?:he|she|him|his|her|hers|himself|herself)\b|\b(?:wi(?:fe|ves)|husbands?|spouses?|partners?|fianc[eé]e?s?|girlfriends?|boyfriends?|ex|mothers?|fathers?|mum|mom|dad|mama|papa|parents?|sons?|daughters?|child(?:ren)?|kids?|bab(?:y|ies)|toddlers?|teenagers?|brothers?|sisters?|siblings?|grand\w+|aunts?|uncles?|cousins?|nieces?|nephews?|in-laws?|famil(?:y|ies)|friends?|neighbou?rs?|roommates?|flatmates?|boss(?:es)?|managers?|colleagues?|co-?workers?|teammates?|employees?|clients?|customers?|patients?|students?|teachers?|landlords?|tenants?|married|divorc\w*|widow\w*|dating|single)\b/iu,
  ],
  [
    "belief",
    /\b(?:relig\w*|catholic\w*|christian\w*|protestant\w*|muslims?|islam\w*|jew(?:s|ish)?|judaism|hindu\w*|buddhis\w*|sikh\w*|atheis\w*|agnostic\w*|church\w*|mosque\w*|synagogue\w*|pray\w*|politic\w*|vote[sd]?|voting|democrats?|republicans?|conservatives?|liberals?|socialis\w*|union\s+member|gay|lesbian\w*|bisexual\w*|transgender|trans|queer|straight|sexual\w*|non-?binary|ethnic\w*|race|immigra\w*|visas?|asylum|refugee\w*|citizen\w*|criminal\w*|convict\w*|arrest\w*|prison|jail|lawsuits?|court)\b/iu,
  ],
];

/** Which kind of personal detail a fact seems to hold, if any. */
export function personalDetailIn(text: string): PersonalDetail | undefined {
  const plain = text.normalize("NFKC");
  return PERSONAL.find(([, pattern]) => pattern.test(plain))?.[0];
}

const SECRET_VALUE =
  /\b(?:pass(?:word|code|phrase|wd)|pwd|pw|pin|cvv|cvc|(?:access|door|gate|garage|alarm|security|recovery|backup|unlock|wi-?fi|2fa|mfa|otp|verification|auth\w*|one[\s-]time)\s+(?:code|key|phrase|number)|api\s*key|secret(?:\s+key)?|token|private\s+key|seed\s+phrase|login)s?\b(?!\s+managers?\b)/iu;
/** A code, key or combination given a value with a digit in it, or anything Wi-Fi with one. */
const CODE_WITH_VALUE =
  /\b(?:code|key|combination|combo)s?\b[^.!?\n]{0,40}?(?:\bis\b|\bare\b|[:=])\s*(?!\d+\s+\p{L})\S*\d|\bwi-?fi\b[^\n]{0,80}?[\p{L}]\S*\d/iu;

export function looksLikeSecret(text: string): boolean {
  const plain = text.normalize("NFKC");
  return (
    SECRET_VALUE.test(plain) ||
    CODE_WITH_VALUE.test(plain) ||
    redactSecretText(plain, { env: process.env }).redactionCount > 0
  );
}

const REMEMBER = /^(?:please[,\s]+)?(?:remember|keep\s+in\s+mind|take\s+note)(?:\s+that)?[,:\s]+/iu;
const CORRECTING = /^(?:no|actually|correction)[,;:\s]+/iu;
const withoutLead = (text: string) =>
  text.normalize("NFKC").replace(/[’‘]/gu, "'").trim().replace(REMEMBER, "").replace(CORRECTING, "");

/** True when the first words make the operator the subject. English only; anything else asks. */
export function isAboutOperator(text: string): boolean {
  return /^(?:(?:the\s+)?(?:operator|user)(?:'s)?|i|i'm|i've|i'd|my|we|we're|our|call\s+me)\b/iu.test(
    withoutLead(text),
  );
}

const NEGATION = /\b(?:not|no|never|none|nor|without|avoid\w*|dislike\w*|hate\w*|stop\w*|cannot|\w+n't)\b/giu;
const ORDERED = /\b(?:over|than|instead|rather|before|after|versus|vs)\b/iu;
const IGNORED = new Set(
  (
    "a an the to of in on at for with and or but that this these those it its is are am be been being was were i me my " +
    "mine myself we us our ours you your they them their operator operator's user user's please remember keep mind note " +
    "always usually generally typically do does did has have had would will should can as by from when while so very " +
    "really just also too own over than instead rather before after versus vs i'm i've i'd we're it's not no never none " +
    "nor without cannot stop avoid actually correction"
  ).split(" "),
);
/** How a preference is put rather than what it is about. */
const ATTITUDE = new Set("prefer preference like love enjoy want use need favor favour dislike hate go".split(" "));
/** Words a summary adds around what was said. They change nothing about the fact. */
const FILLER = new Set(
  "answer reply response explanation format formatted style default standing general work writing written".split(" "),
);

function stem(word: string): string {
  if (/\d/u.test(word) || word.length < 4 || /(?:ss|us|is)$/u.test(word)) return word;
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

/** The words that carry the fact, in the order said. */
function contentWords(text: string): string[] {
  const words =
    withoutLead(text)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+(?:['.:/+#-][\p{L}\p{N}]+)*[+#]*/gu) ?? [];
  return words.filter((word) => !IGNORED.has(word) && !word.endsWith("n't")).map(stem);
}

const isNegative = (text: string) => (withoutLead(text).match(NEGATION)?.length ?? 0) > 0;
const topicWords = (text: string) => contentWords(text).filter((word) => !ATTITUDE.has(word));
const sameWords = (left: readonly string[], right: readonly string[]) => {
  const [a, b] = [new Set(left), new Set(right)];
  return a.size === b.size && [...a].every((word) => b.has(word));
};

/** A pasted page or email is written in the first person too, so a long message proves little. */
const MAX_OWN_MESSAGE = 500;
/** Several lines, or a request about some text, may hold someone else's words. */
const MAY_HOLD_OTHER_TEXT =
  /\n|:\s|\b(?:summari[sz]e|translat\w+|rewrite|rephrase|proofread|paraphrase|(?:reply|respond|answer)\s+to|pretend|role[\s-]?play\w*|act\s+as|let's\s+say|for\s+example|story|character|lyrics|quote\w*)\b/iu;
/** What may come before the operator speaking about themselves. */
const ASIDE =
  /^(?:(?:also|and|but|so|well|ok(?:ay)?|btw|by\s+the\s+way|in\s+general|generally|usually|from\s+now\s+on|going\s+forward)[,\s]+)+/iu;
const NOT_A_STATEMENT =
  /^(?:if|suppose|imagine|say|assume|hypothetically|what|why|how|when|do|does|did|can|could|would|should|is|are|am)\b|\?$/iu;
const NOT_LASTING =
  /\b(?:used\s+to|for\s+now|right\s+now|this\s+(?:time|once|week|month|session|chat|one)|today|tonight|tomorrow|yesterday|just\s+once|at\s+the\s+moment|currently|temporarily|maybe|perhaps|might)\b/iu;

/** A part of such a sentence says more than the operator did. */
const CONDITIONAL = /\b(?:unless|except|if|when|whenever|while|until|only|depend\w*)\b/iu;
const CLAUSE_END = /[,;]|\s[-–—]\s|\b(?:and|but|whereas|though|although|yet)\b/iu;
/** "they prefer" and "you prefer" are not the operator; "I want you to" is. */
const OTHER_SUBJECT = /\b(?:they|you)\b(?!\s+to\b)/iu;

/** The sentence, and each part of it in which the operator is the subject. */
function ownStatements(sentence: string): string[] {
  const parts = CONDITIONAL.test(sentence) ? [] : sentence.split(CLAUSE_END);
  return [sentence, ...parts].map((part) => withoutLead(part).replace(ASIDE, "")).filter(isAboutOperator);
}

/**
 * The message in which the operator said this, or undefined. One sentence, or the operator's own part of one, must
 * hold the words that carry the fact and no others: a word left over may be a condition or someone else. The yes or
 * no must match too and, for a comparison or a refusal, the order.
 */
export function findOwnWords(
  fact: string,
  messages: ReadonlyArray<{ messageId: string; content: string }>,
): string | undefined {
  const needed = topicWords(fact).filter((word) => !FILLER.has(word));
  if (!needed.length) return undefined;
  const negative = isNegative(fact);
  const says = (statement: string): boolean => {
    if (isNegative(statement) !== negative || (OTHER_SUBJECT.test(statement) && !OTHER_SUBJECT.test(fact)))
      return false;
    const said = topicWords(statement).filter((word) => !FILLER.has(word));
    return negative || ORDERED.test(fact) || ORDERED.test(statement)
      ? said.join(" ") === needed.join(" ")
      : sameWords(said, needed);
  };
  return messages.find(
    ({ content }) =>
      content.length <= MAX_OWN_MESSAGE &&
      !MAY_HOLD_OTHER_TEXT.test(withoutLead(content)) &&
      memoryIntentSentences(content).some((sentence) => {
        const plain = sentence.replace(/[’‘]/gu, "'");
        return !NOT_A_STATEMENT.test(withoutLead(plain)) && !NOT_LASTING.test(plain) && ownStatements(plain).some(says);
      }),
  )?.messageId;
}

/** Different words for one answer to a known question, such as "short" and "brief". */
const ANSWER_WORDS = new Set("concise brief short terse detailed thorough long bullet point".split(" "));

/** Whether both answer a known question, and if so whether they say the same in other words. */
function compareAnswers(left: string, right: string): "same" | "related" | undefined {
  const [a, b] = [identifyProperties(left), identifyProperties(right)];
  if (!a.some(({ predicate }) => b.some((other) => other.predicate === predicate))) return undefined;
  const answers = (hints: typeof a) => hints.map(({ predicate, value }) => `${predicate}=${value}`);
  const rest = (text: string) => topicWords(text).filter((word) => !FILLER.has(word) && !ANSWER_WORDS.has(word));
  return sameWords(answers(a), answers(b)) &&
    sameWords(rest(left), rest(right)) &&
    isNegative(left) === isNegative(right)
    ? "same"
    : "related";
}

/** `same`: saying it again adds nothing. `related`: about the same thing, so one may contradict the other. */
export function compareFacts(left: string, right: string): "same" | "related" | undefined {
  const [a, b] = [topicWords(left), topicWords(right)];
  const [setA, setB] = [new Set(a), new Set(b)];
  const shared = [...setA].filter((word) => setB.has(word)).length;
  if (shared && shared === setA.size && shared === setB.size) {
    // The same words in another order can say the opposite, so that asks.
    return isNegative(left) === isNegative(right) && a.join(" ") === b.join(" ") ? "same" : "related";
  }
  const answers = compareAnswers(left, right);
  if (answers) return answers;
  return shared && shared / Math.min(setA.size, setB.size) >= 0.5 ? "related" : undefined;
}

const SECOND_PERSON: Readonly<Record<string, string>> = {
  is: "are",
  has: "have",
  was: "were",
  prefers: "prefer",
  likes: "like",
  wants: "want",
  uses: "use",
  needs: "need",
  works: "work",
  writes: "write",
  lives: "live",
  enjoys: "enjoy",
  dislikes: "dislike",
  avoids: "avoid",
  "doesn't": "don't",
};

/** The fact as the notice says it. Words it can't turn around safely are shown as they are. */
export function describeFactToOperator(text: string): string {
  const plain = withoutLead(text);
  const ended = (value: string) => {
    const sentence = value.charAt(0).toUpperCase() + value.slice(1);
    return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
  };
  const third = /^(?:the\s+)?(?:operator|user)\s+(\S+)(.*)$/isu.exec(plain);
  if (third) {
    const verb = SECOND_PERSON[third[1]!.toLowerCase()];
    if (verb && !/\b(?:they|them|their|theirs|he|she|his|her|him)\b/iu.test(third[2]!))
      return ended(`you ${verb}${third[2]}`);
    return ended(plain);
  }
  if (!/^(?:i|i'm|i've|i'd|my)\b/iu.test(plain)) return ended(plain);
  return ended(
    plain
      .replace(/\bi'm\b/giu, "you are")
      .replace(/\bi am\b/giu, "you are")
      .replace(/\bi was\b/giu, "you were")
      .replace(/\bi've\b/giu, "you have")
      .replace(/\bi'd\b/giu, "you would")
      .replace(/\bi\b/giu, "you")
      .replace(/\bmyself\b/giu, "yourself")
      .replace(/\bmy\b/giu, "your")
      .replace(/\bmine\b/giu, "yours")
      .replace(/\bme\b/giu, "you"),
  );
}
