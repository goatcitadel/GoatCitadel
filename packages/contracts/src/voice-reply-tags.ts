import { fromMarkdown } from "mdast-util-from-markdown";

/**
 * Spoken-reply tags for channel connections whose voice mode is "tagged". The model marks a reply to be read aloud
 * with `[[tts]]`, or supplies the words to read in a `[[tts:text]]…[[/tts:text]]` block that is not shown. Markers
 * inside code are text, not tags.
 */

export interface VoiceReplyTags {
  /** The reply as delivered, without tags. */
  text: string;
  tagged: boolean;
  /** Words to read instead of the reply, from the `[[tts:text]]` blocks. */
  spoken?: string;
}

export const VOICE_REPLY_TAGGED_HINT =
  "Spoken replies: this conversation reads a reply aloud only when you add [[tts]] to it. " +
  "To have different words read aloud, put them in [[tts:text]]...[[/tts:text]]; that text is not shown.";

interface MarkdownNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: readonly MarkdownNode[];
}

interface MarkdownRange {
  start: number;
  end: number;
}

interface InlineBlock extends MarkdownRange {
  tail: RegExp;
}

interface CodeRange extends MarkdownRange {
  inline: boolean;
  backtickFenceStart?: number;
}

// An odd run of backslashes escapes one opening backtick. The next backtick can open a span.
const INLINE_OPENER = /(?=\x60)(?:(?<![\x60\\])|(?<=(?<!\\)(?:\\\\)+)|(?<=(?<!\\)(?:\\\\)*\\\x60))\x60+(?!\x60)/g;
const INCOMPLETE_AUTOLINK = /(?:(?<!\\)|(?<=(?<!\\)(?:\\\\)+))<[a-z][0-9a-z+.-]{1,31}:[^<>\s]*$/iu;
const UNESCAPED_PAREN = /(?:(?<!\\)|(?<=(?<!\\)(?:\\\\)+))[()]/gu;
const HEADING_TAIL = /^[ \t]*$/u;
const PARAGRAPH_TAIL = /^[ \t]*(?:(?:\r\n|\r|\n)[ \t]*)?$/u;
const QUOTE_TAIL = /^[ \t]*(?:(?:\r\n|\r|\n)[ \t]*(?:>[ \t]*)*)?$/u;

function lineStartOffset(text: string, offset: number): number {
  return offset === 0 ? 0 : Math.max(text.lastIndexOf("\n", offset - 1), text.lastIndexOf("\r", offset - 1)) + 1;
}

function markdownCode(reply: string): {
  ranges: CodeRange[];
  autolinks: MarkdownRange[];
  linkDestinations: MarkdownRange[];
  definitions: MarkdownRange[];
  lastInlineBlock?: InlineBlock;
} {
  const ranges: CodeRange[] = [];
  const autolinks: MarkdownRange[] = [];
  const linkDestinations: MarkdownRange[] = [];
  const definitions: MarkdownRange[] = [];
  let lastInlineBlock: InlineBlock | undefined;
  const tree = fromMarkdown(reply, {
    mdastExtensions: [
      {
        enter: {
          resource(token) {
            const { start, end } = token;
            if (start.offset !== undefined && end.offset !== undefined) {
              linkDestinations.push({ start: start.offset - 1, end: end.offset });
            }
          },
        },
      },
    ],
  });
  const nodes: MarkdownNode[] = [tree];
  for (const node of nodes) {
    for (const child of node.children ?? []) nodes.push(child);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;

    if (node.type === "inlineCode") {
      ranges.push({ start, end, inline: true });
    } else if (node.type === "code") {
      const lineStart = lineStartOffset(reply, start);
      const indentation = reply.slice(lineStart, start);
      ranges.push({
        start: /^[ \t]*$/u.test(indentation) ? lineStart : start,
        end,
        inline: false,
        backtickFenceStart: reply.startsWith("```", start) ? start : undefined,
      });
    } else if (node.type === "link" && reply[start] === "<") {
      autolinks.push({ start, end });
    } else if (node.type === "definition") {
      definitions.push({ start, end });
    } else if ((node.type === "paragraph" || node.type === "heading") && end > (lastInlineBlock?.end ?? 0)) {
      const prefix = reply.slice(lineStartOffset(reply, start), start);
      const tail = node.type === "heading" ? HEADING_TAIL : prefix.includes(">") ? QUOTE_TAIL : PARAGRAPH_TAIL;
      lastInlineBlock = { start, end, tail };
    }
  }
  ranges.sort((left, right) => left.start - right.start);
  return { ranges, autolinks, linkDestinations, definitions, lastInlineBlock };
}

function unfinishedResourceTag(reply: string, literalRanges: readonly MarkdownRange[]): number | undefined {
  const parsedEndings = new Map<string, ReturnType<typeof markdownCode>>();
  const parseEnding = (ending: string) => {
    let parsed = parsedEndings.get(ending);
    if (!parsed) {
      parsed = markdownCode(reply + ending);
      parsedEndings.set(ending, parsed);
    }
    return parsed;
  };

  for (const match of reply.matchAll(/\][(:]/gu)) {
    const delimiter = match.index;
    if (literalRanges.some((range) => delimiter >= range.start && delimiter < range.end)) continue;
    const start = delimiter + 2;
    const bracket = deferPossibleTag(reply, start, reply.length);
    if (bracket === reply.length) break;

    if (match[0] === "]:") {
      // A reference definition can appear when the destination or title closes.
      const closingTokens = ['"', "'", ")", ">"];
      if (
        closingTokens.some((ending) =>
          parseEnding(ending).definitions.some((range) => range.start <= delimiter && range.end > reply.length),
        )
      ) {
        return bracket;
      }
    } else {
      // The closing tokens must finish the actual outer link or image, not a delimiter inside its destination.
      let nesting = 1;
      for (const parenthesis of reply.slice(start).matchAll(UNESCAPED_PAREN)) {
        nesting += parenthesis[0] === "(" ? 1 : -1;
      }
      const close = ")".repeat(Math.min(33, Math.max(1, nesting)));
      const endings = [close, ">" + close, '"' + close, "'" + close];
      if (
        endings.some((ending) =>
          parseEnding(ending).linkDestinations.some((range) => range.start === delimiter && range.end > reply.length),
        )
      ) {
        return bracket;
      }
    }
  }
  return undefined;
}

function deferPossibleTag(reply: string, start: number, end: number): number {
  if (start >= end) return end;
  const text = reply.slice(start, end);
  const tag = text.search(COMPLETE_TAG);
  const partialTag = withoutTagStartAtEnd(text).length;
  return start + (tag === -1 ? partialTag : Math.min(tag, partialTag));
}

function streamingEnd(reply: string, markdown: ReturnType<typeof markdownCode>): number {
  const { ranges, autolinks, linkDestinations, definitions, lastInlineBlock } = markdown;
  const literalRanges = [...ranges, ...autolinks, ...linkDestinations, ...definitions];
  let inlineScanEnd = reply.length;
  const lastCode = ranges.at(-1);
  if (lastCode?.end === inlineScanEnd) {
    // A closing run at the edge can still grow. A backtick fence's opening line can still turn into inline code.
    if (lastCode.inline) {
      inlineScanEnd = lastCode.start;
    } else if (lastCode.backtickFenceStart !== undefined && !/[\r\n]/u.test(reply.slice(lastCode.backtickFenceStart))) {
      inlineScanEnd = lastCode.backtickFenceStart;
    }
  }
  let end = deferPossibleTag(reply, inlineScanEnd, reply.length);
  const autolink = INCOMPLETE_AUTOLINK.exec(reply);
  if (autolink && !ranges.some((range) => autolink.index >= range.start && autolink.index < range.end)) {
    // Markdown may reclassify inline code in this URI after its closing angle bracket arrives.
    // Keep the already stable URL prefix visible and defer the part that may contain a tag.
    end = deferPossibleTag(reply, autolink.index + 1, end);
  }
  for (const definition of definitions) {
    if (HEADING_TAIL.test(reply.slice(definition.end))) {
      end = deferPossibleTag(reply, definition.start, end);
    }
  }
  const pendingResource = unfinishedResourceTag(reply, literalRanges);
  if (pendingResource !== undefined) end = Math.min(end, pendingResource);
  inlineScanEnd = Math.min(inlineScanEnd, end);
  if (!lastInlineBlock || !lastInlineBlock.tail.test(reply.slice(lastInlineBlock.end, inlineScanEnd))) return end;
  for (const match of reply.slice(lastInlineBlock.start, inlineScanEnd).matchAll(INLINE_OPENER)) {
    const start = lastInlineBlock.start + match.index;
    if (!literalRanges.some((range) => start >= range.start && start < range.end)) {
      return deferPossibleTag(reply, start, end);
    }
  }
  return end;
}

// Code and literal slot openers are set aside while tags are read, so only generated slots are restored.
const CODE_SLOT = /\uE000(\d+)\uE001/g;
const EXCESS_LINE_BREAKS = /((?:\r\n|\r(?!\n)|(?<!\r)\n){2})(?:\r\n|\r(?!\n)|(?<!\r)\n)+/gu;
// A block the model never closed runs to the end of the reply. A tag takes the spaces after it with it.
const SPOKEN_BLOCK = /\[\[\s*tts\s*:\s*text\s*\]\]([\s\S]*?)(?:\[\[\s*\/\s*tts\s*:\s*text\s*\]\][ \t]*|$)/gi;
const MARKER = /\[\[\s*tts\s*\]\][ \t]*/gi;
const TAG_FORMS = ["[[tts]]", "[[tts:text]]", "[[/tts:text]]"];
const COMPLETE_TAG = /\[\[\s*(?:tts\s*|\/?\s*tts\s*:\s*text\s*)\]\]/iu;

function readTags(reply: string, streaming: boolean): VoiceReplyTags {
  if (!reply.includes("[[") && !(streaming && reply.endsWith("["))) {
    return { text: reply, tagged: false };
  }
  const markdown = markdownCode(reply);
  const previewEnd = streaming ? streamingEnd(reply, markdown) : reply.length;
  const code: string[] = [];
  const saveCode = (span: string) => `\uE000${code.push(span) - 1}\uE001`;
  const escapeSlots = (text: string) => text.replace(/\uE000/g, saveCode);
  let masked = "";
  let end = 0;
  for (const range of markdown.ranges) {
    if (range.start >= previewEnd) break;
    masked += escapeSlots(reply.slice(end, range.start));
    end = Math.min(range.end, previewEnd);
    masked += saveCode(reply.slice(range.start, end));
  }
  masked += escapeSlots(reply.slice(end, previewEnd));
  const restore = (value: string) => value.replace(CODE_SLOT, (_slot, index: string) => code[Number(index)] ?? "");
  let tagged = false;
  const spokenParts: string[] = [];
  const input = streaming ? withoutTagStartAtEnd(masked) : masked;
  let shown = input
    .replace(SPOKEN_BLOCK, (_block, words: string) => {
      tagged = true;
      const spokenWords = restore(words).trim();
      if (spokenWords) spokenParts.push(spokenWords);
      return "";
    })
    .replace(MARKER, () => {
      tagged = true;
      return "";
    });
  if (!tagged && !streaming) return { text: reply, tagged: false };
  // Streaming text must only grow, so it is left as it comes; a finished reply loses the blank lines tags left.
  if (!streaming) shown = shown.replace(EXCESS_LINE_BREAKS, "$1");
  const spoken = spokenParts.join(" ") || undefined;
  const text = restore(streaming ? shown : shown.trim());
  return spoken ? { text, tagged, spoken } : { text, tagged };
}

export function extractVoiceReplyTags(reply: string): VoiceReplyTags {
  const result = readTags(reply, false);
  return !result.text && result.spoken ? { ...result, text: result.spoken } : result;
}

/** Drops the start of a tag still arriving at the end of a streaming reply: `[`, `[[`, `[[tt`, `[[/tts:te`. */
function withoutTagStartAtEnd(text: string): string {
  const start = text.endsWith("[") && !text.endsWith("[[") ? text.length - 1 : text.lastIndexOf("[[");
  if (start < 0) return text;
  const tail = text.slice(start).replace(/\s+/g, "").toLowerCase();
  return TAG_FORMS.some((form) => tail.length < form.length && form.startsWith(tail)) ? text.slice(0, start) : text;
}

/**
 * The reply as Chat shows it: no tags and no hidden spoken words. While a reply streams, the start of a tag still
 * arriving is held back, and what is shown only ever grows. Markers inside code stay as written.
 */
export function hideVoiceReplyTags(reply: string, options: { streaming?: boolean } = {}): string {
  return readTags(reply, options.streaming === true).text;
}
