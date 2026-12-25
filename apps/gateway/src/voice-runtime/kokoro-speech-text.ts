/**
 * Writes a reply the way a person would say it. eSpeak NG, which works out Kokoro's pronunciation, otherwise reads
 * "$1,234.56" as "dollar one thousand…", "5-10" as "five dash ten" and an emoji by its name.
 */

const UNITS: Record<string, readonly [string, string]> = {
  $: ["dollar", "cent"],
  "£": ["pound", "penny"],
  "€": ["euro", "cent"],
};
const SCALES: Record<string, string> = { k: "thousand", m: "million", b: "billion", bn: "billion", t: "trillion" };
const TITLES: Record<string, string> = { Dr: "Doctor", Mr: "Mister", Mrs: "Missus", Ms: "Miz", Prof: "Professor" };
const SIZES: Record<string, string> = { KB: "kilobyte", MB: "megabyte", GB: "gigabyte", TB: "terabyte" };
const MONTHS = "January February March April May June July August September October November December".split(" ");

const MONEY =
  /(?<![A-Za-z])([$£€])(\d+(?:,\d{3})*)(\.\d+)?(?:\s?(thousand|million|billion|trillion)\b|(k|m|bn|b|t)\b)?( [a-z]+)?/gi;
/** Four digits that are a quantity rather than a year: "2048 tokens", "1920x1080", "1999 files". */
const YEAR =
  /(?<![\d.,$£€#:/x-])(19|20)(\d\d)\b(?![.,:/-]\d|\s?(?:%|px|ms|[KMGT]B|tokens?|files?|items?|rows?|lines?|words?|characters?|people|messages?|users|records|requests|steps|bytes|pixels|points|tests|times|hours|minutes|entries|dollars?|pounds?|euros?)\b|x\d)/g;

function plural(count: string, one: string): string {
  if (count === "1") return one;
  return one === "penny" ? "pence" : `${one}s`;
}

function sayMoney(
  symbol: string,
  whole: string,
  fraction: string | undefined,
  scaleWord: string | undefined,
  scaleLetter: string | undefined,
  next: string | undefined,
): string {
  const [unit, small] = UNITS[symbol] ?? ["", ""];
  const scale = scaleWord?.toLowerCase() ?? (scaleLetter ? SCALES[scaleLetter.toLowerCase()] : undefined);
  const after = next ?? "";
  if (scale) {
    // "a $10k budget": before the thing it describes, the unit stays singular.
    const describes = scaleLetter !== undefined && next !== undefined && !FOLLOWS_AMOUNT.has(next.trim().toLowerCase());
    return `${whole}${fraction ?? ""} ${scale} ${describes ? unit : `${unit}s`}${after}`;
  }
  if (!fraction) return `${whole} ${plural(whole, unit)}${after}`;
  if (fraction.length !== 3) return `${whole}${fraction} ${unit}s${after}`;
  const cents = String(Number(fraction.slice(1)));
  if (cents === "0") return `${whole} ${plural(whole, unit)}${after}`;
  const change = `${cents} ${plural(cents, small)}`;
  return whole === "0" ? `${change}${after}` : `${whole} ${plural(whole, unit)} and ${change}${after}`;
}

/** Words that come after an amount without being the thing it describes. */
const FOLLOWS_AMOUNT = new Set(
  "a an and are as at but by each every for from if in is last less more next now of on or over per so than that the then this to total under was were when which while with".split(
    " ",
  ),
);

function sayYear(century: string, rest: string): string {
  const year = Number(rest);
  if (century === "20" && year < 10) return `${century}${rest}`;
  if (year === 0) return `${century} hundred`;
  return year < 10 ? `${century} oh ${year}` : `${century} ${rest}`;
}

/** "5-10" is a range. "555-7890" is a phone number, unless both sides are round, as in "500-1000". */
function sayRange(match: string, from: string, dash: string, to: string): string {
  const phone = from.length === 3 && to.length === 4 && !(from.endsWith("0") && to.endsWith("0"));
  const range = dash === "–" || (Number(from) < Number(to) && !to.startsWith("0") && !phone);
  return range ? `${from} to ${to}` : match;
}

const AMOUNT = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
/** "10 - 4 = 6", also with a currency sign on every amount. */
const SUBTRACTION = new RegExp(
  String.raw`(?<![\w.,-])([$£€]?)(${AMOUNT})\s?[-–−]\s?\1(${AMOUNT})(?=\s?=\s?([-–−]?)\1(${AMOUNT}))`,
  "g",
);

/** "1-3 = 1 point" names a range, not a sum. The two are told apart by whether the sum works out. */
function saySubtraction(
  match: string,
  sign: string,
  from: string,
  less: string,
  minus: string,
  result: string,
): string {
  const [first = 0, second = 0, last = 0] = [from, less, result].map((amount) => Number(amount.replaceAll(",", "")));
  const worksOut = Math.abs(first - second - (minus ? -last : last)) < 0.001;
  return worksOut ? `${sign}${from} minus ${sign}${less}` : match;
}

function sayDate(match: string, year: string, month: string, day: string): string {
  const name = MONTHS[Number(month) - 1];
  return name && Number(day) >= 1 && Number(day) <= 31 ? `${name} ${Number(day)}, ${year}` : match;
}

/** Text ready for Kokoro, or an empty string when there is nothing to say, such as a lone emoji. */
export function kokoroSpeechText(text: string): string {
  const spoken = text
    .replace(/[‘’]/g, "'")
    .replace(/\u200D|\uFE0F|\u20E3/g, "")
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}/gu, " ")
    .replace(/\s*[›→⇒]\s*/g, ", ")
    .replace(/\b(\d{4})-(\d\d)-(\d\d)\b/g, sayDate)
    .replace(SUBTRACTION, saySubtraction)
    .replace(/(?<=[$£€]\d[\d,.]*)\s*[-–]\s*(?=[$£€]\d)/g, " to ")
    .replace(/(?<![\w.,-])(\d+)\s?([-–])\s?(\d+)(?![\w-]|[.,]\d)/g, sayRange)
    .replace(/\bUS(?=\$\d)/g, "")
    .replace(MONEY, (_match, symbol, whole, fraction, scaleWord, scaleLetter, next) =>
      sayMoney(symbol, whole, fraction, scaleWord, scaleLetter, next),
    )
    .replace(YEAR, (_match, century: string, rest: string) => sayYear(century, rest))
    // Not the street in "123 Main Dr. Turn left".
    .replace(
      /(?<!\d\s+(?:\p{Lu}\p{Ll}+\s+)+)\b(Dr|Mr|Mrs|Ms|Prof)\.(?=\s+\p{Lu})/gu,
      (_match, title: string) => TITLES[title] ?? title,
    )
    // "Main St. Then" is a street and a new sentence, so only a saint after a lowercase word is spelled out.
    .replace(/(?<=(?:^|[\s(])(?:[a-z]+\s+)?)(?<!\p{Lu}\p{Ll}+\s)St\.(?=\s+\p{Lu})/gu, "Saint")
    .replace(/\bvs\.?(?=\s)/g, "versus")
    .replace(/\be\.g\.,?/g, "for example")
    .replace(/\bi\.e\.,?/g, "that is")
    .replace(/\betc\.(?=\s+[a-z])/g, "etcetera")
    .replace(/#(?=\d)/g, "number ")
    .replace(/(\d)\s?([KMGT]B)\b/g, (match, digit: string, size: string, offset: number, whole: string) => {
      const single = digit === "1" && !/[\d.,]/.test(whole.charAt(offset - 1));
      return `${digit} ${SIZES[size] ?? match}${single ? "" : "s"}`;
    })
    .replace(/\s+([.,!?;:]+)(?=[\s"')”]|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : "";
}
