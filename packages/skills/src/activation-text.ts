// File references describe operands, so their segments should not count as implicit skill intent.
// Handle quoted paths with spaces before stripping unquoted filenames and paths.
export function stripSkillFileReferences(text: string): string {
  return text
    .replace(/(["'`])(?:[A-Za-z]:[\\/]|[\\/]|[\p{L}\p{N}_.-]+[\\/])[^\r\n]*?\1/gu, " … ")
    .replace(/[^\s"'\x60<>()[\]{},;]+/gu, (token) =>
      /[\\/]/u.test(token) || /^\.?[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[\p{L}][\p{L}\p{N}_-]*[.!?:]?$/u.test(token)
        ? " … "
        : token,
    );
}

// A composer mention begins a token and includes a source prefix.
export function extractQualifiedSkillMentions(text: string): string[] {
  return Array.from(text.toLowerCase().matchAll(/(?:^|\s)\$([a-z][a-z0-9_-]*:[a-z0-9:_-]+)/g), (match) => match[1]!);
}

// Scripts written without spaces, or that attach particles to words, have no word edges to check.
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD_ENDING = /^(?:s|es|ed|er|ers|ing|ings)?(?![\p{L}\p{N}])/u;

/** Whether lowercased text contains the trigger as its own word or phrase, allowing ordinary endings ("plans", "planning"). */
export function matchesSkillTrigger(text: string, trigger: string): boolean {
  const wanted = trigger.trim().toLowerCase();
  if (!wanted) return false;
  if (UNSPACED_SCRIPT.test(wanted)) return text.includes(wanted);
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
    const startsInsideWord =
      /^[\p{L}\p{N}]/u.test(wanted) && /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, at - 2), at));
    if (!startsInsideWord && endsAsWord(wanted, text.slice(at + wanted.length, at + wanted.length + 8))) return true;
  }
  return false;
}

function endsAsWord(wanted: string, following: string): boolean {
  const last = wanted.at(-1)!;
  if (!/[\p{L}\p{N}]/u.test(last)) return true;
  // Endings on two letters make other words: "pr" is not "pred".
  if (wanted.length <= 2) return /^s?(?![\p{L}\p{N}])/u.test(following);
  // "release" + "d", and "plan" + "ning" with its doubled consonant.
  const ending = following.startsWith(last) ? following.slice(1) : undefined;
  return (
    WORD_ENDING.test(following) ||
    (last === "e" && /^(?:d|r|rs)(?![\p{L}\p{N}])/u.test(following)) ||
    (ending !== undefined && /^(?:ed|er|ers|ing|ings)(?![\p{L}\p{N}])/u.test(ending))
  );
}
