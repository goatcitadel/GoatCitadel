const MAX_PATTERN_LENGTH = 512;
const MAX_TOOL_NAME_LENGTH = 512;
const LINE_BREAK = /[\n\r\u2028\u2029]/u;

export function matchesToolPattern(pattern: string, toolName: string): boolean {
  const trimmed = pattern.trim();
  const name = toolName.trim();
  if (!trimmed || !name || trimmed.length > MAX_PATTERN_LENGTH || name.length > MAX_TOOL_NAME_LENGTH) {
    return false;
  }
  if (trimmed === "*") {
    return true;
  }
  if (!trimmed.includes("*")) {
    return trimmed === name;
  }
  return matchesWildcards(trimmed, name);
}

export function matchesAnyToolPattern(values: Iterable<string>, toolName: string): boolean {
  for (const value of values) {
    if (matchesToolPattern(value, toolName)) {
      return true;
    }
  }
  return false;
}

/**
 * Finds each fixed part in order, from left to right. A regular expression would try every split again, and a pattern
 * full of `*` can come from an imported file.
 */
function matchesWildcards(pattern: string, name: string): boolean {
  if (LINE_BREAK.test(name)) return false;
  const [first, ...rest] = pattern.split("*") as [string, ...string[]];
  const last = rest.at(-1) ?? "";
  if (!name.startsWith(first)) return false;
  let position = first.length;
  for (const part of rest.slice(0, -1)) {
    const found = name.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  return name.length - last.length >= position && name.endsWith(last);
}
