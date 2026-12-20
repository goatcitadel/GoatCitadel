import { redactSecretText } from "./secret-redaction.js";

export const REASONING_BLOCK_TAGS: readonly string[] = [
  "think",
  "thinking",
  "reasoning",
  "internal_reasoning",
  "analysis",
];
const INTERNAL_BLOCK_TAGS = new Set([
  ...REASONING_BLOCK_TAGS,
  "tool_call",
  "tool_result",
  "tool_use",
  "internal_trace",
]);
export interface ChannelOutboundSanitizeOptions {
  neutralizeMentions?: boolean;
  maxLength?: number;
}

export interface ChannelOutboundSanitizeResult {
  message: string;
  removedBlockCount: number;
  redactedSecretCount: number;
  neutralizedMentionCount: number;
  truncated: boolean;
}

export function sanitizeChannelOutboundMessage(
  message: string,
  options: ChannelOutboundSanitizeOptions = {},
): ChannelOutboundSanitizeResult {
  if (!message) {
    return emptySanitizeResult(message);
  }

  let truncated = false;
  const result = sanitizeMessageSegment(message, options);
  let sanitized = result.message;
  const { removedBlockCount, redactedSecretCount, neutralizedMentionCount } = result;

  if (typeof options.maxLength === "number" && options.maxLength > 0 && sanitized.length > options.maxLength) {
    const limit = Math.floor(options.maxLength);
    const marker = "\n[message truncated]";
    sanitized =
      limit < marker.length ? sanitized.slice(0, limit) : sanitized.slice(0, limit - marker.length).trimEnd() + marker;
    truncated = true;
  }

  if (removedBlockCount === 0 && redactedSecretCount === 0 && neutralizedMentionCount === 0 && !truncated) {
    return emptySanitizeResult(message);
  }

  return {
    message: normalizeWhitespaceAfterSanitizing(sanitized),
    removedBlockCount,
    redactedSecretCount,
    neutralizedMentionCount,
    truncated,
  };
}

function sanitizeMessageSegment(
  segment: string,
  options: ChannelOutboundSanitizeOptions,
): Omit<ChannelOutboundSanitizeResult, "truncated"> {
  const markupSanitized = stripInternalMarkupBlocks(segment);
  const secretSanitized = redactOutboundSecrets(markupSanitized.message);
  let next = secretSanitized.message;
  let neutralizedMentionCount = 0;
  if (options.neutralizeMentions) {
    const mentionSanitized = neutralizeOutboundMentions(next);
    next = mentionSanitized.message;
    neutralizedMentionCount = mentionSanitized.count;
  }

  return {
    message: next,
    removedBlockCount: markupSanitized.count,
    redactedSecretCount: secretSanitized.count,
    neutralizedMentionCount,
  };
}

function stripInternalMarkupBlocks(message: string): { message: string; count: number } {
  // Inspect every delimiter in source order. Separate passes can erase an inner opener
  // before its matching pass sees it and release a private suffix after a mismatched close.
  const tokens =
    /<!--\s*(reasoning|thinking|internal)?|--!?>|<\/[a-z_]+\s*>|\[\/[a-z_]+\s*\]|<[a-z_]+(?=[\s>])|\[[a-z_]+(?=[\s\]])/gi;
  const stack: string[] = [];
  const readEnd = createTagEndReader(message);
  let cursor = 0;
  let count = 0;
  const visible: string[] = [];

  for (let match = tokens.exec(message); match; match = tokens.exec(message)) {
    const token = match[0];
    const wasPublic = stack.length === 0;
    if (token.startsWith("<!--")) {
      if (wasPublic && !match[1]) continue;
      // A closing tag quoted in a comment cannot end an outer block. HTML comments don't nest.
      if (stack.at(-1) !== "<!--") stack.push("<!--");
    } else if (token === "-->" || token === "--!>") {
      if (stack.at(-1) !== "<!--") continue;
      stack.pop();
    } else {
      const closing = token[1] === "/";
      const name = (closing ? token.slice(2, -1).trimEnd() : token.slice(1)).toLowerCase();
      if (!INTERNAL_BLOCK_TAGS.has(name)) continue;
      const key = token[0] + name;
      if (closing) {
        if (stack.at(-1) !== key) continue;
        stack.pop();
      } else {
        const after = readEnd(key, tokens.lastIndex);
        if (after === undefined) continue;
        tokens.lastIndex = after;
        stack.push(key);
      }
    }
    if (wasPublic) {
      if (match.index > cursor) appendVisible(visible, message.slice(cursor, match.index));
      count += 1;
    }
    if (stack.length === 0) {
      cursor = tokens.lastIndex;
      const joined = readJoinedOpener(visible, message, cursor, readEnd);
      if (joined) {
        stack.push(joined.key);
        tokens.lastIndex = joined.after;
        count += 1;
      }
    }
  }

  // Only resume public output when every opener has a matching close.
  if (stack.length === 0) visible.push(message.slice(cursor));
  return { message: visible.join(""), count };
}

function createTagEndReader(message: string) {
  // Look ahead only to the next bracket of the same name. Cache that boundary so a
  // series of links, including ones formed at joins, never rescans the remaining text.
  const boundaries = new Map<string, { index: number; closing: boolean }>();
  function hasExplicitClose(key: string, from: number): boolean {
    const known = boundaries.get(key);
    if (known && known.index >= from) return known.closing;
    const tags = /\[(\/?)([a-z_]+)(?=[\s\]])/gi;
    tags.lastIndex = from;
    for (let tag = tags.exec(message); tag; tag = tags.exec(message)) {
      if ("[" + tag[2]!.toLowerCase() !== key) continue;
      const closing = tag[1] === "/";
      boundaries.set(key, { index: tag.index, closing });
      return closing;
    }
    boundaries.set(key, { index: message.length, closing: false });
    return false;
  }

  return (key: string, from: number): number | undefined => {
    const bracket = key.startsWith("[");
    const end = message.indexOf(bracket ? "]" : ">", from);
    if (end === -1) return message.length;
    const attributes = message.slice(from, end);
    // A missing delimiter or an embedded opener leaves no safe boundary to resume at.
    if (attributes.includes("<") || attributes.includes("[")) return message.length;
    if (
      bracket &&
      message[end + 1] === "(" &&
      (!attributes || /^[ \t]+[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(attributes))
    ) {
      // A link label may be just the tag name. A bare parenthesis or a structured attribute is still private.
      const destination = /\((?:https?:\/\/|mailto:|#|\.{0,2}\/)[^\s<>()]+\)/iy;
      destination.lastIndex = end + 1;
      if (destination.test(message) && !hasExplicitClose(key, destination.lastIndex)) return undefined;
    }
    return end + 1;
  };
}

const MAX_OPENER_LENGTH = 1 + Math.max(...Array.from(INTERNAL_BLOCK_TAGS, (name) => name.length));

/** Removing a block can join two fragments into a new opener. Inspect only the join, even across several removals. */
function readJoinedOpener(
  visible: string[],
  message: string,
  cursor: number,
  readEnd: ReturnType<typeof createTagEndReader>,
) {
  let prefix = "";
  for (let i = visible.length - 1; i >= 0 && prefix.length < MAX_OPENER_LENGTH; i--) {
    const part = visible[i]!;
    const tail = /^\s/u.test(part) ? " " : part.slice(prefix.length - MAX_OPENER_LENGTH);
    const offset = Math.max(tail.lastIndexOf("<"), tail.lastIndexOf("["));
    if (offset === -1) {
      prefix = tail + prefix;
      continue;
    }
    prefix = tail.slice(offset) + prefix;
    // Allow arbitrary padding immediately after an HTML comment delimiter.
    const padding = /[!-]{0,3}\s*/y;
    padding.lastIndex = cursor;
    padding.exec(message);
    const probe = prefix + message.slice(cursor, padding.lastIndex + MAX_OPENER_LENGTH + 1);
    const token = /^(?:<!--\s*(?:reasoning|thinking|internal)|<[a-z_]+(?=[\s>])|\[[a-z_]+(?=[\s\]]))/i.exec(probe)?.[0];
    if (!token || token.length < prefix.length) return;
    const from = cursor + token.length - prefix.length;
    const comment = token.startsWith("<!--");
    if (!comment && !INTERNAL_BLOCK_TAGS.has(token.slice(1).toLowerCase())) return;
    const after = comment ? from : readEnd(token.toLowerCase(), from);
    if (after === undefined) return;
    const before = part.length - tail.length + offset;
    visible.length = i;
    if (before) visible.push(part.slice(0, before));
    return { key: comment ? "<!--" : token.toLowerCase(), after };
  }
}

/** Keep whitespace runs intact for output but count each as one character when probing comment prefixes. */
function appendVisible(parts: string[], text: string): void {
  for (const part of text.split(/(\s+)/u)) {
    if (!part) continue;
    if (/^\s/u.test(part) && /^\s/u.test(parts.at(-1) ?? "")) parts[parts.length - 1] += part;
    else parts.push(part);
  }
}

function redactOutboundSecrets(message: string): { message: string; count: number } {
  const redacted = redactSecretText(message);
  return { message: redacted.value, count: redacted.redactionCount };
}

function neutralizeOutboundMentions(message: string): { message: string; count: number } {
  let count = 0;
  const neutralized = message
    .replace(/@everyone\b/gi, () => {
      count += 1;
      return "@ everyone";
    })
    .replace(/@here\b/gi, () => {
      count += 1;
      return "@ here";
    })
    .replace(/<@!?[0-9]+>/g, () => {
      count += 1;
      return "[user mention]";
    })
    .replace(/<@&[0-9]+>/g, () => {
      count += 1;
      return "[role mention]";
    });
  return { message: neutralized, count };
}

function normalizeWhitespaceAfterSanitizing(value: string): string {
  // Lines are trimmed by index: `/[ \t]+\n/g` rescanned a long space and tab
  // run with no line break after it from every position (quadratic).
  return value
    .split("\n")
    .map(trimTrailingSpacesAndTabs)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function trimTrailingSpacesAndTabs(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    end -= 1;
  }
  return line.slice(0, end);
}

function emptySanitizeResult(message: string): ChannelOutboundSanitizeResult {
  return {
    message,
    removedBlockCount: 0,
    redactedSecretCount: 0,
    neutralizedMentionCount: 0,
    truncated: false,
  };
}
