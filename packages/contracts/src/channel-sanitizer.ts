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
    /<!--\s*(reasoning|thinking|internal)?|-->|<\/[a-z_]+\s*>|\[\/[a-z_]+\s*\]|<[a-z_]+(?=[\s>])|\[[a-z_]+(?=[\s\]])/gi;
  const stack: string[] = [];
  let cursor = 0;
  let count = 0;
  let next = "";

  for (let match = tokens.exec(message); match; match = tokens.exec(message)) {
    const token = match[0];
    const wasPublic = stack.length === 0;
    if (token.startsWith("<!--")) {
      if (wasPublic && !match[1]) continue;
      // A closing tag quoted in a comment cannot end an outer block. HTML comments don't nest.
      if (stack.at(-1) !== "<!--") stack.push("<!--");
    } else if (token === "-->") {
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
        const bracket = token[0] === "[";
        const end = message.indexOf(bracket ? "]" : ">", tokens.lastIndex);
        const attributes = message.slice(tokens.lastIndex, end === -1 ? undefined : end);
        // A missing delimiter, or another opener inside this one, leaves no safe boundary to resume at.
        tokens.lastIndex =
          end === -1 || attributes.includes("<") || attributes.includes("[") ? message.length : end + 1;
        // Preserve ordinary Markdown labels such as [analysis notes](url).
        if (
          bracket &&
          end !== -1 &&
          message[end + 1] === "(" &&
          /^[ \t]+[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(attributes)
        )
          continue;
        stack.push(key);
      }
    }
    if (wasPublic) {
      next += message.slice(cursor, match.index);
      count += 1;
    }
    if (stack.length === 0) cursor = tokens.lastIndex;
  }

  // Only resume public output when every opener has a matching close.
  return { message: stack.length ? next : next + message.slice(cursor), count };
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
