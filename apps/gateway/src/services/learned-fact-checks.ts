import { redactSecretText } from "@goatcitadel/contracts";
import { identifyReviewMemoryProperty, memoryIntentSentences } from "./memory-intent-service.js";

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
const isSubsequence = (part: readonly string[], whole: readonly string[]) => {
  let at = 0;
  for (const word of whole) if (word === part[at]) at += 1;
  return at === part.length;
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

/**
 * The message in which the operator said this, or undefined. One sentence must hold every word that carries the fact,
 * with the same yes or no and, for a comparison, in the same order.
 */
export function findOwnWords(
  fact: string,
  messages: ReadonlyArray<{ messageId: string; content: string }>,
): string | undefined {
  const needed = topicWords(fact).filter((word) => !FILLER.has(word));
  if (!needed.length) return undefined;
  const negative = isNegative(fact);
  const ordered = ORDERED.test(fact);
  return messages.find(
    ({ content }) =>
      content.length <= MAX_OWN_MESSAGE &&
      !MAY_HOLD_OTHER_TEXT.test(withoutLead(content)) &&
      memoryIntentSentences(content).some((sentence) => {
        const plain = sentence.replace(/[’‘]/gu, "'");
        if (
          NOT_A_STATEMENT.test(withoutLead(plain)) ||
          NOT_LASTING.test(plain) ||
          !isAboutOperator(withoutLead(plain).replace(ASIDE, ""))
        )
          return false;
        if (isNegative(plain) !== negative) return false;
        const saidWords = topicWords(plain);
        return ordered || ORDERED.test(plain)
          ? isSubsequence(needed, saidWords)
          : needed.every((word) => saidWords.includes(word));
      }),
  )?.messageId;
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
  const [first, second] = [identifyReviewMemoryProperty(left), identifyReviewMemoryProperty(right)];
  if (first && second && first.predicate === second.predicate)
    return first.value === second.value && isNegative(left) === isNegative(right) ? "same" : "related";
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
